#!/usr/bin/env python3
"""Create a disposable, synthetic Qian SQLite fixture using the real PLM services.

Run with the PLM virtualenv's Python and an explicit --plm-root checkout. The output directory must not exist and
the SQLite file must be directly inside it. No inherited application environment
or .env file is consumed: seeding runs in a clean child inside the new directory.
All identities and runtime settings are private fixture data, never stdout.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys


def private_json(path: Path, value: dict) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def prepare(output_dir: Path, sqlite_path: Path) -> tuple[Path, Path]:
    if output_dir.is_symlink() or sqlite_path.is_symlink():
        raise ValueError("OUTPUT_SYMLINK")
    output_dir = output_dir.resolve()
    sqlite_path = sqlite_path.resolve()
    if output_dir.exists() or output_dir.is_symlink():
        raise ValueError("OUTPUT_EXISTS")
    if sqlite_path.parent != output_dir or sqlite_path.suffix not in {".db", ".sqlite", ".sqlite3"}:
        raise ValueError("SQLITE_OUTSIDE_NEW_OUTPUT")
    if sqlite_path.exists() or not output_dir.parent.is_dir():
        raise ValueError("OUTPUT_INVALID")
    output_dir.mkdir(mode=0o700)
    descriptor = os.open(sqlite_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(descriptor)
    return output_dir, sqlite_path


def seed_worker(output_dir: Path) -> None:
    """Invoked only in the clean subprocess, never against a preexisting database."""
    private = json.loads((output_dir / "seed-input.json").read_text(encoding="utf-8"))
    from yuantus.cli import seed_identity, seed_meta
    from yuantus.api.dependencies.auth import Identity, _ensure_local_user, _ensure_rbac_user
    from yuantus.database import SessionLocal
    from yuantus.meta_engine.models.item import Item
    from yuantus.meta_engine.permission.models import Access, Permission
    from yuantus.meta_engine.services.baseline_service import BaselineService
    from yuantus.meta_engine.services.qian_bom_baselines import QianBomBaselines
    from yuantus.meta_engine.services.qian_stock_review import ReviewBinding
    from yuantus.meta_engine.version.models import ItemVersion
    from yuantus.security.auth.service import AuthService
    from yuantus.security.rbac.models import RBACRole

    tenant, org = private["tenant"], private["org"]
    accounts = private["accounts"]
    for user_id, (name, account) in enumerate(accounts.items(), start=1):
        seed_identity(tenant=tenant, org=org, username=account["login"], password=account["password"],
                      password_env=None, email=account["login"] + "@example.invalid", user_id=user_id,
                      roles=",".join(account["roles"]), superuser=name == "fixtureAdmin")
        account["authUserId"] = user_id
    seed_meta(tenant=tenant, org=org, auth_user_id=1, reset_transition_roles=False)
    with SessionLocal() as db:
        for name, account in accounts.items():
            identity = Identity(user_id=account["authUserId"], tenant_id=tenant, org_id=org,
                                username=account["login"], email=account["login"] + "@example.invalid",
                                is_superuser=name == "fixtureAdmin")
            _ensure_local_user(db, identity)
            linked = _ensure_rbac_user(db, identity)
            if linked is None:
                raise RuntimeError("SYNTHETIC_RBAC_LINK_FAILED")
            for role_name in account["roles"]:
                role = db.query(RBACRole).filter_by(name=role_name).first()
                if role is None:
                    role = RBACRole(name=role_name, is_active=True)
                    db.add(role)
                    db.flush()
                if role not in linked.roles:
                    linked.roles.append(role)
            account["rbacUserId"] = linked.id
            # Verify the generated password against the actual identity service.
            assert AuthService(db).authenticate(tenant_id=tenant, username=account["login"], password=account["password"]).id == account["authUserId"]
        db.commit()
        root = Item(id="qian-synthetic-assembly", config_id="qian-synthetic-assembly-config", item_type_id="Part",
                    is_current=True, state="Released", properties={"name": "合成复核装配", "item_number": "QIAN-SYNTHETIC-ASSEMBLY", "tenant_id": tenant, "org_id": org})
        child = Item(id="qian-synthetic-bolt", config_id="qian-synthetic-bolt-config", item_type_id="Part",
                     is_current=True, state="Released", properties={"name": "合成同图号螺栓", "item_number": "QIAN-SYNTHETIC-BOLT", "drawing_number": "QIAN-SYNTHETIC-BOLT", "tenant_id": tenant, "org_id": org})
        db.add_all([root, child])
        db.flush()
        positions = []
        lines = []
        for name in ["left", "right"]:
            line = Item(id="qian-synthetic-line-" + name, config_id="qian-synthetic-position-" + name,
                        item_type_id="Part BOM", source_id=root.id, related_id=child.id, is_current=True,
                        state="Released", properties={"quantity": 2, "uom": "EA", "tenant_id": tenant, "org_id": org})
            db.add(line)
            lines.append(line)
            positions.append({"name": name, "lineId": line.id, "lineConfig": line.config_id,
                              "childId": child.id, "childConfig": child.config_id, "reviewKey": secrets.token_hex(16)})
        db.commit()
        service = BaselineService(db)
        baseline_ids = []
        for index, label in enumerate(["A", "B"]):
            if index:
                for line in lines:
                    line.properties = {**line.properties, "quantity": 3}
            version = ItemVersion(id="qian-synthetic-version-" + label, item_id=root.id, revision=label,
                                  version_label=label, branch_name="main", is_current=True,
                                  is_released=True, generation=index + 1)
            db.add(version)
            db.flush()
            root.current_version_id = version.id
            db.commit()
            baseline = service.create_baseline(name="合成冻结基线 " + label, description="Synthetic Qian browser acceptance",
                root_item_id=root.id, root_version_id=version.id, max_levels=1, effective_at=None,
                include_substitutes=False, include_effectivity=False, line_key="child_config",
                rbac_user_id=accounts["fixtureAdmin"]["rbacUserId"], roles=["admin"], baseline_type="bom")
            service.release_baseline(baseline.id, user_id=accounts["fixtureAdmin"]["rbacUserId"])
            baseline_ids.append(baseline.id)
        # Only the purchaser may read the right relation. The engineer retains
        # access to the assembly and left relation, but cannot fully compare it.
        permission = Permission(id="qian-synthetic-right-read", name="Synthetic purchaser right-position read")
        db.add(permission)
        db.add(Access(id="qian-synthetic-right-purchaser", permission=permission, identity_id="purchaser", can_get=True))
        lines[1].permission_id = permission.id
        lines[1].permission_origin = "explicit"
        db.commit()
        purchaser = accounts["purchaser"]
        comparison = QianBomBaselines(db, rbac_user_id=purchaser["rbacUserId"], roles=purchaser["roles"], tenant_id=tenant, org_id=org).compare(root.id, *baseline_ids)
        assert len(comparison["changes"]) == 2
        assert all(change["kind"] == "quantity_changed" and change["before"]["quantity"] == "2" and change["after"]["quantity"] == "3" for change in comparison["changes"])
        engineer = accounts["restrictedEngineer"]
        try:
            QianBomBaselines(db, rbac_user_id=engineer["rbacUserId"], roles=engineer["roles"], tenant_id=tenant, org_id=org).compare(root.id, *baseline_ids)
        except ValueError:
            pass
        else:
            raise RuntimeError("SYNTHETIC_RESTRICTION_NOT_ENFORCED")
        bindings = []
        for position in positions:
            binding = ReviewBinding(key=position["reviewKey"], tenant=tenant, org=org, root=root.id,
                before=baseline_ids[0], after=baseline_ids[1], side="after", line_id=position["lineId"],
                line_config=position["lineConfig"], child_id=position["childId"], child_config=position["childConfig"], bind_source_position=True)
            bindings.append(vars(binding))
            position["destinationKey"] = binding.destination_key()
        private_json(output_dir / "manifest.json", {"version": 1, "synthetic": True, "tenant": tenant, "org": org,
            "sqlitePath": private["sqlitePath"], "plmRoot": private["plmRoot"], "rootItemId": root.id, "beforeBaselineId": baseline_ids[0],
            "afterBaselineId": baseline_ids[1], "drawingNumber": "QIAN-SYNTHETIC-BOLT", "positions": positions,
            "accounts": accounts, "runtime": private["runtime"], "plmBindings": bindings,
            "verified": {"realFrozenBaselines": 2, "changedPositions": 2, "restrictedComparisonRefused": True}})


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plm-root", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--sqlite-path", required=True, type=Path)
    args = parser.parse_args(argv)
    try:
        plm_root = args.plm_root.resolve()
        if not all((plm_root / relative).is_file() for relative in [
            "src/yuantus/cli.py", "src/yuantus/meta_engine/services/qian_bom_baselines.py",
            "src/yuantus/meta_engine/services/qian_stock_review.py",
        ]):
            raise ValueError("PLM_ROOT_INVALID")
        output_dir, sqlite_path = prepare(args.output_dir, args.sqlite_path)
    except (ValueError, OSError) as error:
        code = str(error) if isinstance(error, ValueError) else "OUTPUT_UNAVAILABLE"
        print(json.dumps({"status": "refused", "code": code}))
        return 2
    accounts = {name: {"login": login, "password": secrets.token_urlsafe(24), "roles": roles} for name, login, roles in [
        ("fixtureAdmin", "qian-fixture-admin", ["admin"]),
        ("purchaser", "qian-synthetic-purchaser", ["purchaser"]),
        ("restrictedEngineer", "qian-synthetic-engineer", ["engineer"]),
    ]}
    runtime = {"YUANTUS_DATABASE_URL": "sqlite:///" + str(sqlite_path), "YUANTUS_IDENTITY_DATABASE_URL": "sqlite:///" + str(sqlite_path),
               "YUANTUS_TENANCY_MODE": "single", "YUANTUS_SCHEMA_MODE": "create_all", "YUANTUS_AUTH_MODE": "required",
               "YUANTUS_JWT_SECRET_KEY": secrets.token_urlsafe(40)}
    private_json(output_dir / "seed-input.json", {"tenant": "qian-synthetic-tenant", "org": "qian-synthetic-org", "accounts": accounts,
                                                  "sqlitePath": str(sqlite_path), "plmRoot": str(plm_root), "runtime": runtime})
    script = Path(__file__).resolve()
    # Construct an explicit environment; never copy os.environ or use the caller's .env.
    env = {**runtime, "PYTHONPATH": str(plm_root / "src"), "PYTHONIOENCODING": "utf-8", "PYTHONNOUSERSITE": "1"}
    worker = "import runpy,sys; m=runpy.run_path(sys.argv[1]); m['seed_worker'](__import__('pathlib').Path(sys.argv[2]))"
    try:
        result = subprocess.run([sys.executable, "-c", worker, str(script), str(output_dir)], env=env, cwd=output_dir,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120, check=False)
    except (OSError, subprocess.TimeoutExpired):
        print(json.dumps({"status": "failed", "code": "SYNTHETIC_SEED_WORKER_UNAVAILABLE"}))
        return 1
    descriptor = os.open(output_dir / "seed.log", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(result.stdout)
    if result.returncode:
        print(json.dumps({"status": "failed", "code": "SYNTHETIC_SEED_FAILED"}))
        return 1
    print(json.dumps({"status": "ready", "counts": {"accounts": 3, "baselines": 2, "positions": 2}}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
