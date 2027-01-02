"""Validate a single D6 lane and keep counts plus synthetic screenshots only."""
from pathlib import Path
import json
import shutil
import sys

ENGINES = ('chromium', 'firefox', 'webkit')
FILE = 'attendance-d6-dates-browser.db.test.ts'
DST = 'D6 New York DST gap cannot reuse a valid Shanghai-browser draft'


def validate_real(report):
    assert report['success'] is True
    assert report['numTotalTests'] == report['numPassedTests'] == 3
    assert report['numFailedTests'] == report['numPendingTests'] == 0
    assert report.get('numTodoTests', 0) == 0
    suite, = report['testResults']
    assert Path(suite['name']).name == FILE and suite['status'] == 'passed'
    items = suite['assertionResults']
    assert all(item.get('retryCount', 0) == 0 for item in items)
    assert sorted(item['title'] for item in items) == [
        engine + ' preserves Shanghai dates and minutes in a New York browser' for engine in ENGINES
    ]
    assert all(item['status'] == 'passed' and not item.get('failureMessages') for item in items)


def specs(node):
    yield from node.get('specs', ())
    for child in node.get('suites', ()):
        yield from specs(child)


def validate_dst(report):
    # The raw Playwright error can contain request data. Emit only fixed codes and counts.
    for spec in specs(report):
        for item in spec['tests']:
            for result in item['results']:
                if result['status'] == 'passed':
                    continue
                engine = item['projectName'] if item['projectName'] in ENGINES else 'unknown'
                stage = next((s['title'] for s in result.get('steps', ())
                              if s.get('error') and s['title'] in ('correct', 'submit')), 'other')
                status = 'timeout' if result['status'] == 'timedOut' else 'failed'
                print('D6 DST', engine, stage, status, 'ms', int(result['duration']))
    assert not report['errors'] and report['stats']['expected'] == 3
    assert all(report['stats'][kind] == 0 for kind in ('skipped', 'unexpected', 'flaky'))
    projects = []
    for spec in specs(report):
        assert spec['title'] == DST and Path(spec['file']).name == 'attendance-makeup-request.spec.ts'
        for item in spec['tests']:
            result, = item['results']
            assert result['retry'] == 0 and result['status'] == 'passed' and not result['errors']
            assert item['expectedStatus'] == 'passed' and item['status'] == 'expected'
            projects.append(item['projectName'])
    assert sorted(projects) == list(ENGINES)


def main(lane, source, pictures, output):
    if not __debug__ or lane not in ('real', 'dst'):
        raise ValueError('D6_REQUIRE_LANE_AND_ASSERTIONS')
    report = json.loads(Path(source).read_text())
    pictures, output = Path(pictures), Path(output)
    output.mkdir(parents=True, exist_ok=False)
    counts = report if lane == 'real' else report.get('stats', {})
    names = ('numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests') if lane == 'real' else ('expected', 'skipped', 'unexpected', 'flaky')
    observed = {key: counts[key] for key in names if type(counts.get(key)) is int}
    (output / 'observed.json').write_text(json.dumps(observed, indent=2) + '\n')
    saved = []
    for engine in ENGINES:
        suffixes = ('leave', 'reloaded') if lane == 'real' else ('gap',)
        for suffix in suffixes:
            target = f'{engine}-{suffix}.png'
            files = [pictures / target] if lane == 'real' else list(pictures.glob(f'*/{engine}-d6-gap.png'))
            if len(files) != 1 or not files[0].is_file():
                continue
            image = files[0]
            assert image.resolve().is_relative_to(pictures.resolve()) and not image.is_symlink()
            with image.open('rb') as png:
                assert png.read(8) == bytes.fromhex('89504e470d0a1a0a') and image.stat().st_size > 1000
            shutil.copyfile(image, output / target)
            saved.append(target)
    if lane == 'real':
        validate_real(report)
    else:
        validate_dst(report)
    assert len(saved) == (6 if lane == 'real' else 3)
    summary = {'lane': lane, 'passed': 3, 'projects': dict.fromkeys(ENGINES, 1), 'images': saved}
    (output / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    print('D6', lane, 'passed', 3, 'images', len(saved))


if __name__ == '__main__':
    main(*sys.argv[1:])
