#!/usr/bin/env python3
"""Assemble a Windows R95 prerelease from an immutable on-prem build. No network, release or deployment actions."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import tempfile
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED, ZIP_STORED

HERE = Path(__file__).resolve().parent
R94 = '6319565d143b6f956375f1ff3e58d735c9ef2fd5'
PATCH = '7fc9c5364f3579543795370b758c6b314483450b'
V15 = 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92'
PREVIOUS = 'MetaSheet-R94-Windows-Offline-6319565d14.zip'
OLD_SHA256 = '3f8ee2e1bcb7958e85f7a53e774f6d43dd91c7f4ec69145c17eb4051a3c20053'
MIGRATIONS = ['packages/core-backend/src/db/migrations', 'packages/core-backend/migrations']
INSTALLERS = ['Upgrade-Offline.ps1', 'Register-YidaOwner.ps1', 'Prepare-Offline.ps1', 'Restore-Backup.ps1']
GENERATOR = ['r89-windows-yida-build.mjs','r88-yida-upgrade-contract.mjs',
             'metasheet-r88-test-build.mjs','metasheet-r88-test-package.mjs',
             'metasheet-r88-migration-runner.cjs','web-dist-retain-assets.mjs',
             'onprem-migration-inventory.mjs']
SOURCES = {'a933175fdd':537, '87ab10e6ed':537, '786ad0f144':539, '4f4a0d1b8c':539,
           'eb3d202668':560, '2ca057ffd2':562, 'a1104cfb6d':552, 'efaa46e2b8':572, '4a7e85326f':572}

def check(ok, reason):
    if not ok:
        raise ValueError(reason)

def git(*args):
    return subprocess.check_output(['git', '-C', str(REPO), *args])

def source(sha, path):
    return git('show', sha + ':' + path)

def node(*args, cwd=None):
    return subprocess.check_output(['node', *map(str, args)], cwd=cwd, text=True, env={
        'PATH':os.environ['PATH'], 'LANG':'en_US.UTF-8', 'TZ':'UTC', 'NODE_DISABLE_COMPILE_CACHE':'1'})

def filehash(file):
    sha = hashlib.sha256()
    with file.open('rb') as f:
        for block in iter(lambda:f.read(1024*1024), b''):
            sha.update(block)
    return sha.hexdigest()

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def sidecar(file):
    return file.with_name(file.name + '.sha256')

def checksum(file):
    return filehash(file) + '  ' + file.name + '\n'

def verify_sum(file):
    line = sidecar(file).read_text(encoding='utf-8-sig').strip()
    check(line.split() == [filehash(file), file.name], 'Checksum mismatch: ' + file.name)

def check_ancestor(base, sha):
    git('merge-base','--is-ancestor',base,sha)

def sql_names(files):
    return sorted({PurePosixPath(file).stem for file in files
                   if not PurePosixPath(file).name.startswith(('_','.'))
                   and PurePosixPath(file).suffix in ('.ts','.sql','.js','.cjs','.mjs')})

def tree_names(sha):
    files = git('ls-tree','-r','--name-only',sha,'--',*MIGRATIONS).decode().splitlines()
    return sql_names([name for name in files if str(PurePosixPath(name).parent) in MIGRATIONS])

def ledger(sha):
    check(re.fullmatch('[0-9a-f]{40}', sha), 'Use a 40-character git commit')
    check_ancestor(R94,sha)
    check_ancestor(sha,'refs/remotes/origin/main')
    check(source(R94, 'pnpm-lock.yaml') == source(sha, 'pnpm-lock.yaml'), 'Changed lockfile, build a new offline cache')
    check(not git('diff','--name-only',R94,PATCH,'--',*MIGRATIONS,'packages/core-backend/src/db/migration-provider.ts'),
          'Cannot assume same migration history for the R94 follow-up')
    oldbytes = source(PATCH,'r94/R94-migrations.json')
    check(sha256(oldbytes) == 'b4aa94edb125ddeb3bf1424489087739b2c39c3b527b8b347e2e12b957b2b6da','Unexpected R94 migration manifest')
    old = json.loads(oldbytes)
    base = tree_names(R94)
    check(old['gitCommit'] == R94 and old['freshCount'] == len(base) == 573 and sorted(old['freshMigrations']) == base, 'R94 ledger mismatch')
    check(set(old['pendingFrom']) == set(SOURCES), 'Unexpected R94 source list')
    current = tree_names(sha)
    check(set(base) < set(current), 'Missing source migrations or no increment')
    extra = sorted(set(current)-set(base))
    check({'zzzz20261230100000_stock_prep_inventory_snapshot','zzzz20261230120000_stock_prep_default_warehouse'}.issubset(extra),
          'Stock preparation migrations not found')
    origins = {}
    for short,need in old['pendingFrom'].items():
        check(len(need)==len(set(need)) and set(need)<=set(base) and len(base)-len(need)==SOURCES[short], 'R94 source validation failed')
        origins[short] = sorted(need+extra)
    origins[R94[:10]] = extra
    origins[PATCH[:10]] = extra
    return {'gitCommit':sha, 'freshCount':len(current),'pendingFrom':origins,'freshMigrations':current}

def write_windows(file, text):
    file.write_bytes(text.replace('\r\n','\n').replace('\n','\r\n').encode('utf-8-sig'))

def replace_checked(text, old, new):
    check(text.count(old)==1,'Guide text missing or ambiguous: ' + old[:40])
    return text.replace(old,new)

def prepare_docs(kit, plan):
    sha = plan['gitCommit']
    short = sha[:10]
    n = plan['freshCount']
    def read(name):
        return source(PATCH, 'r94/'+name).decode('utf-8-sig').replace('\r\n','\n')
    guide = read('START-HERE.txt').replace('R94','R95').replace(R94,sha).replace('Offline-'+R94[:10]+'.zip','Offline-'+short+'.zip')
    guide = guide.replace('宜搭沿用 R93 的默认设置','宜搭沿用 R94 的默认设置').replace('R92、R93 已','R92、R93、R94 已').replace('R92 和 R93 默认','R92、R93 和 R94 默认')
    guide = replace_checked(guide, '离线安装包 · 宜搭默认打开','离线安装升级包（预发布版）· 宜搭默认打开')
    guide = replace_checked(guide, '一、先确认原版，准备备份', '一、先确认原版，准备备份\n\n本次 Windows 演练范围为全新安装及从官方 R94（6319565d14）直接升级。具体结果见本版发布说明。其余来源保留原版校验规则，未在本次逐一演练，须先在隔离副本上验证。')
    guide, lines = re.subn(r'迁移 (\d+) → 573，待执行 \d+ 项',lambda m:f'迁移 {m[1]} → {n}，待执行 {n-int(m[1])} 项', guide)
    check(lines==6,'Missing legacy upgrade table')
    guide = replace_checked(guide, '\n\n升级脚本会从安装目录', f'\n  R94      6319565d14、7fc9c5364f    迁移 573 → {n}，待执行 {n-573} 项\n\n升级脚本会从安装目录')
    guide = replace_checked(guide,'清单应含本版新增的 zzzz20261229100000_add_integration_yida_target_setting_closed_reason。','清单应含 zzzz20261230100000_stock_prep_inventory_snapshot 和 zzzz20261230120000_stock_prep_default_warehouse。从 R93 或更早版本升级还应含 zzzz20261229100000_add_integration_yida_target_setting_closed_reason。')
    guide = replace_checked(guide,'桥接程序要在中文 Windows 上运行（非 Unicode 程序的语言是中文）。英文 Windows 读不了这个程序文件，会一直是 unhealthy，请联系开发方。','如未恢复正常，请暂停拉取，核对桥接程序版本和启动日志。')
    guide = replace_checked(guide,'漏了这一步，下级零件数正好等于读取上限的部件会被当成没有读完，整个项目都拉取不了。','未重启前不要开始下一次拉取。')
    check('R94-YiDa' not in guide and 'R94-migrations' not in guide and 'R94-Windows-Offline' not in guide and guide.count('MetaSheet-R95-Windows-Offline-'+short+'.zip')==2,'Stale R94 instructions')
    write_windows(kit/'START-HERE.txt',guide)
    old = read('R89-Windows.zh-CN.md')
    guide = '# R95 Windows 全新安装和宜搭验收\n\n本说明随 R95 预发布包提供。升级已有站点请改看同包的 START-HERE.txt。全新安装请先阅读其中第一、二、三节，核对外包和必要配置。安装和启动均不会自动向宜搭发送数据。\n\n' + old[old.index('R89 和 R91 的 Windows 新装'):]
    guide = guide.replace('R89 和 R91 的 Windows 新装','R95 的 Windows 新装').replace(r'C:\R89',r'C:\R95').replace('‘R89-YiDa’','‘R95-YiDa’')
    guide = re.sub('R89-YiDa.(?:（R91 为 .*?）)', 'R95-YiDa'+chr(96),guide)
    check('R89-YiDa' not in guide and 'R95-YiDa' in guide,'Stale companion instructions')
    write_windows(kit/'R89-Windows.zh-CN.md',guide)
    receipt = read('ACCEPTANCE.txt')
    receipt = receipt.replace('R94 Windows 实机验收回执 · 6319565d14','R95 Windows 预发布版实机验收回执 · '+short).replace('R92、R93 已','R92、R93、R94 已').replace('R93 和本版新增功能','R93、R94 及后续功能')
    table = (f'原版（勾选）  □ R89（537，待 {n-537}）  □ R89.1（539，待 {n-539}）\n'
             f'              □ 备料工作台测试版 a1104cfb6d（552，待 {n-552}）\n'
             f'              □ R91（560，待 {n-560}）  □ R92（562，待 {n-562}）\n'
             f'              □ R93（572，待 {n-572}）  □ R94（573，待 {n-573}）  □ 新装（0，待 {n}）\n')
    receipt = receipt[:receipt.index('原版（勾选）')]+table+receipt[receipt.index('原提交 ____'):]
    receipt = replace_checked(receipt,'预检 ____ → 573，待迁移 ____ 项   复检同库 573 → 573，待迁移 ____ 项', f'预检 ____ → {n}，待迁移 ____ 项   复检同库 {n} → {n}，待迁移 0 项，实际 ____ 项')
    receipt = replace_checked(receipt,'未测项、脱敏错误码、操作顺序和实际结果', '''R95 备料与宜搭回归（仅使用合成数据和模拟连接。缺少条件请填未测，勿尝试真实读取或推送）

33 ____ 核对默认发料仓与库存快照。跨项目共用库存不重复抵扣，单位不同的物料分开列示。
34 ____ 快照满 24 小时后，物料缺口、编码匹配率及展开明细一并撤下。唤醒页面后也不显示过期值。
35 ____ 核对导出的 BOM 层级、安装位置、用量与单位。相同父件、不同单位的明细均有保留。
36 ____ 在模拟连接中核对宜搭配置、预览和回读结果。未授权时不发送，重复查看不新增记录。
37 ____ 按回退说明试恢复升级前备份。核对原始迁移、各表行数及原版本的启动情况。

未测项、脱敏错误码、操作顺序和实际结果''')
    write_windows(kit/'ACCEPTANCE.txt',receipt)
    manifest = kit/'R95-migrations.json'
    manifest.write_text(json.dumps(plan,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    sidecar(manifest).write_text(checksum(manifest),encoding='ascii')
    for name in INSTALLERS:
        (kit/name).write_bytes(source(sha, 'scripts/ops/'+name))

def names(z):
    byname = {}
    seen = set()
    for item in z.infolist():
        n = item.filename.removeprefix('./')
        if item.is_dir() and not n:
            continue
        parts = n.rstrip('/').split('/')
        check(all(x not in ('','.','..') and not x.endswith((' ','.')) for x in parts) and '\\' not in n and ':' not in n and
              not stat.S_ISLNK(item.external_attr>>16), 'Invalid archive member')
        check(n.rstrip('/').casefold() not in seen,'Duplicate archive member: '+n)
        seen.add(n.rstrip('/').casefold())
        if not item.is_dir():
            byname[n] = item
    return byname

def copy_offline(kit, archive):
    check(filehash(archive) == OLD_SHA256, 'Expected the official R94 zip (hash mismatch)')
    old_roster = {path:digest for digest,path in (line.split('  ',1) for line in source(PATCH,'r94/files.sha256').decode().splitlines())}
    with ZipFile(archive) as z:
        files = names(z)
        for f in ['R94-migrations.json','START-HERE.txt','ACCEPTANCE.txt','R89-Windows.zh-CN.md']:
            check(sha256(z.read(files[f])) == old_roster[f],'Mismatch with R94 delivery records: '+f)
        selected = {f for f in files if f.startswith('Offline/')}
        check(selected == {f for f in old_roster if f.startswith('Offline/')} and len(selected)==4, 'R94 offline cache file list')
        (kit/'Offline').mkdir()
        for f in sorted(selected):
            with z.open(files[f]) as src, (kit/f).open('xb') as dst:
                shutil.copyfileobj(src,dst)
            check(filehash(kit/f)==old_roster[f], 'Unexpected offline cache: '+f)
    for name in ('pnpm-9.15.9.tgz','pnpm-store-v3.tar.gz'):
        verify_sum(kit/'Offline'/name)

def tool_sources(dirpath,sha):
    for name in GENERATOR:
        (dirpath/name).write_bytes(source(sha,'scripts/ops/'+name))
    js = """import {buildWindowsCompanion} from './r89-windows-yida-build.mjs';
import fs from 'node:fs'
const [root, out, sha, migrations] = process.argv.slice(2);
console.log(JSON.stringify(buildWindowsCompanion(root, out, sha, JSON.parse(fs.readFileSync(migrations, 'utf8')))))
"""
    (dirpath/'build.mjs').write_text(js,encoding='utf-8')
    added = git('diff','--diff-filter=A','--name-only',V15,sha,'--',*MIGRATIONS).decode().splitlines()
    (dirpath/'added.json').write_text(json.dumps(sorted(PurePosixPath(f).stem for f in added)),encoding='ascii')

def companion(dirpath,app,kit,sha):
    tool_sources(dirpath,sha)
    output = kit/'R95-YiDa'
    built = json.loads(node(dirpath/'build.mjs',app,output,sha,dirpath/'added.json',cwd=dirpath))
    verified = json.loads(node(output/'metasheet-r88-test-package.mjs','verify',cwd=dirpath))
    check(verified['verified'] is True and built['frozenCommit']==verified['frozenCommit']==sha and
          verified['files']==built['files']>0,'Companion verification failed')
    print('Companion verified, files:',verified['files'])

def artifact_files(artifact,sha,run,attempt,work,kit,plan):
    all_zips = list(artifact.rglob('metasheet-multitable-onprem-*.zip'))
    check(len(all_zips)==1,'Expected one multitable-onprem application zip in the extracted workflow artifact')
    archive = all_zips[0]
    here = archive.parent
    stem = archive.stem
    short = sha[:10]
    match = re.fullmatch(r'metasheet-multitable-onprem-v[0-9.]+-(r95-\d{8}-'+short+')',stem)
    check(match,'Missing R95 date tag or wrong commit suffix')
    tag = match[1]
    releases = [archive,here/(stem+'-deploy-bootstrap.ps1'),here/(stem+'-deploy-bootstrap.bat')]
    sums = (here/'SHA256SUMS').read_text().splitlines()
    for file in releases:
        check(file.is_file() and not file.is_symlink() and file.stat().st_size>0,'Missing artifact file')
        verify_sum(file)
        check(sums.count(checksum(file).strip())==1,'CI SHA256SUMS mismatch')
        for f in (file,sidecar(file)):
            shutil.copyfile(f,kit/f.name)
        verify_sum(kit/file.name)
    zipfile = kit/archive.name
    freeze = (here/'freeze-block.txt').read_text().splitlines()
    check(len(freeze)==8,'Invalid CI freeze block')
    pins = 'plugins/plugin-integration-core/lib/sealed-export/vectors/s6a-package-provenance-pins.json'
    pinsha = sha256(source(sha,pins))
    check(dict(x.split('=',1) for x in freeze)=={
          'serviceRuntimeSha':sha,'releaseTag':'NOT_PUBLISHED','packageFile':archive.name,
          'packageSha256':filehash(zipfile),'packageProvenanceManifestDigest':pinsha,
          'customerScope':'SYNTHETIC_SINGLE_CUSTOMER','sourceMode':'READ_ONLY','externalWrite':'false'},
          'Frozen artifact metadata differs from the selected candidate')
    report = json.loads((here/'verify'/(archive.name+'.verify.json')).read_bytes())
    check(report['ok'] is True and report['packageName']==report['packageRootInArchive']==stem and report['archiveType']=='zip',
          'Expected successful ZIP verifier output')
    mandatory = {'checksum','required-content','deployability-contract'}
    check(mandatory <= {x['name'] for x in report['checks'] if x['status']=='PASS'}, 'Required ZIP verification not passed')
    with ZipFile(zipfile) as z:
        files=names(z)
        check(all(f.startswith(stem+'/') for f in files),'Unexpected application root')
        check(z.testzip() is None,'Damaged application archive')
        z.extractall(work)
    app = work/stem
    prov = json.loads((app/'BUILD_PROVENANCE.json').read_bytes())
    meta = json.loads((app/'PACKAGE-METADATA.json').read_bytes())
    check(prov['gitCommit']==sha and prov['gitRef']=='main' and prov['sourceIsOnOriginMain'] in ('true','unknown') and
          prov['ciRunId']==str(run) and prov['ciRunAttempt']==str(attempt) and prov['packageName']==meta['name']==stem and
          prov['tag']==meta['tag']==tag, 'Expected a matching main build and run attempt')
    check(meta['windowsYidaPush'] is True and meta['windowsMigrationPlanRequired'] is True and meta['pnpmVersion']=='9.15.9'
          and meta['artifactKind']=='deployable-onprem-app-package' and meta['directReplaceSafe'] is False
          and meta['nodeModulesBundled'] is False and 'windowsYidaPolicy' not in meta, 'Wrong package profile')
    check((app/'pnpm-lock.yaml').read_bytes()==source(sha,'pnpm-lock.yaml'),'Packaged lockfile differs')
    check(filehash(app/pins)==pinsha,'Seal digest mismatch')
    check(filehash(app/'scripts/ops/multitable-onprem-deploy-launcher.ps1')==filehash(releases[1]), 'Unmatched launcher')
    check((stem+'-deploy-bootstrap.ps1').encode() in releases[2].read_bytes(),'Unmatched bootstrap wrapper')
    backend=app/'packages/core-backend'
    inventory_script = work/'verify-inventory.mjs'
    inventory_script.write_bytes(source(sha,'scripts/ops/onprem-migration-inventory.mjs'))
    node(inventory_script,app,cwd=work)
    inventory = json.loads((backend/'dist/onprem-migrations.json').read_bytes())
    check(inventory['version']==1 and sql_names(inventory['files'])==plan['freshMigrations'],
          'Packaged migrations mismatch against the R95 ledger')
    for f in ('plugins/plugin-integration-core/lib/yida-form-readback.cjs',
              'plugins/plugin-integration-core/lib/yida-reconciliation-port.mjs',
              'plugins/plugin-integration-core/lib/stock-preparation-org-shortage.cjs'):
        check((app/f).read_bytes()==source(sha,f),'Packaged runtime differs: '+f)
    print('Verified main build',sha,'run',run,'attempt',attempt,'ZIP',filehash(zipfile))
    return app,[file.name for file in releases]

def make_zip(kit,output):
    files = sorted(f for f in kit.rglob('*') if f.is_file())
    check(all(not f.is_symlink() for f in files),'Unexpected symlink')
    roster = {f.relative_to(kit).as_posix():filehash(f) for f in files}
    with ZipFile(output,'x') as z:
        for file in files:
            name = file.relative_to(kit).as_posix()
            info = ZipInfo(name,(2027,1,1,0,0,0))
            info.create_system = 3
            info.external_attr = 0o100644<<16
            info.compress_type = ZIP_STORED if name.endswith(('.zip','.tar.gz','.tgz')) else ZIP_DEFLATED
            with z.open(info,'w') as dst, file.open('rb') as src:
                shutil.copyfileobj(src,dst)
    with ZipFile(output) as z:
        entries=names(z)
        check(set(entries)==set(roster),'Output roster mismatch')
        for n,entry in entries.items():
            h=hashlib.sha256()
            with z.open(entry) as f:
                for block in iter(lambda:f.read(1024*1024),b''):
                    h.update(block)
            check(h.hexdigest()==roster[n],'Incorrect zip member: '+n)
    sidecar(output).write_text(checksum(output),encoding='ascii')
    verify_sum(output)
    print('Verified every ZIP member:',len(roster))
    print(checksum(output).strip())

def main():
    global REPO
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo',type=Path,default=Path.cwd())
    parser.add_argument('--sha',required=True)
    parser.add_argument('--run',type=int)
    parser.add_argument('--attempt',type=int,default=1)
    parser.add_argument('--artifact',type=Path)
    parser.add_argument('--out',type=Path)
    parser.add_argument('--r94',type=Path,default=HERE/PREVIOUS)
    parser.add_argument('--check-only',action='store_true',help='Verify git inventory and create temporary instructions without packaging')
    args=parser.parse_args()
    REPO = args.repo.resolve()
    plan = ledger(args.sha)
    print('R94 -> R95: 573 ->',plan['freshCount'],'pending',len(plan['pendingFrom'][R94[:10]]),'supported source commits',len(plan['pendingFrom']))
    if args.check_only:
        with tempfile.TemporaryDirectory(dir=HERE) as temp:
            kit = Path(temp)
            prepare_docs(kit,plan)
            tool_sources(kit,args.sha)
            if args.r94.is_file() and args.r94.stat().st_size==220586657:
                copy_offline(kit,args.r94)
                print('Official R94 cache verified')
            print('Inventory and templates OK. No R95 artifact checked or generated.')
        return
    check(args.run and args.run>0 and args.attempt>=1 and args.artifact and args.out,'Supply run, extracted artifact and empty output directory')
    out = args.out.resolve()
    out.mkdir(exist_ok=True,parents=True)
    check(not any(out.iterdir()), 'Output directory must be empty')
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        work = Path(tmp)
        kit = work/'kit'
        kit.mkdir()
        prepare_docs(kit,plan)
        copy_offline(kit,args.r94)
        app,artifacts = artifact_files(args.artifact.resolve(),args.sha,args.run,args.attempt,work,kit,plan)
        companion(work,app,kit,args.sha)
        (kit/'SHA256SUMS').write_text(''.join(checksum(kit/f) for f in artifacts+['R95-migrations.json']+INSTALLERS),encoding='ascii')
        output = work/('MetaSheet-R95-Windows-Offline-'+args.sha[:10]+'.zip')
        make_zip(kit,output)
        for f in (output,sidecar(output)):
            f.rename(out/f.name)
    print('Output:',out)

if __name__=='__main__':
    main()
