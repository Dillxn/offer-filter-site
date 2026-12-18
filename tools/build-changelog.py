#!/usr/bin/env python3
"""Builds /changelog/, the public list of what changed in each published version, from the app's RELEASE_NOTES.md.

    python3 tools/build-changelog.py                    # from ../dasher-offer-filter
    python3 tools/build-changelog.py --app-repo PATH    # another checkout of the app repository
    python3 tools/build-changelog.py --check            # exit 1 if changelog/index.html is out of date

Run it at every release, after tools/sync-release.py, so the page lists exactly the versions up to the one the
download button offers (assets/release.json); notes for a version not yet published stay off the page.

RELEASE_NOTES.md is written for the developer: it quotes reports, names classes and constants, and records how each
change was checked. The page keeps only what a driver needs: each version's headline and the bold lead of each of
its points, with code names, quotes and the notes about tests, logs, legal texts and verification left out. The full
notes stay one link away on GitHub.

Each version's date is the day its heading first appeared in RELEASE_NOTES.md (from git history; a shallow clone is
deepened with `git fetch --unshallow` when it can be). A date already on the page is kept when history can't say,
and the newest version takes assets/release.json's date. Only the Python standard library is used.
"""
import argparse
import datetime
import html
import importlib.util
import json
import os
import pathlib
import re
import subprocess
import sys

SITE = pathlib.Path(__file__).resolve().parents[1]
TARGET = SITE / 'changelog/index.html'
NOTES = 'RELEASE_NOTES.md'
NOTES_URL = 'https://github.com/Dillxn/dasher-offer-filter/blob/main/RELEASE_NOTES.md'

sys.dont_write_bytecode = True  # importing build-legal.py leaves no __pycache__ behind
_spec = importlib.util.spec_from_file_location('build_legal', SITE / 'tools/build-legal.py')
legal = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(legal)

VERSION = re.compile(r'^## (\d+\.\d+\.\d+)\s*[—–-]\s*(.+?)\s*$')
LEAD = re.compile(r'^[-*] \*\*(.+?)\*\*')
SUBHEAD = re.compile(r'^### (.+?)\s*$')
# Points meant for the developer: how a change was checked, logs, legal-text bookkeeping, owner decisions.
INTERNAL = re.compile(r'\bowner\b|\bhis\b|\bhe\b|\btests?\b|\bverif|\bunverified\b|\bsimulat|\brenders?\b|\bprobe\b'
                      r'|\blogs?\b|\bdiagnostics?$|^notice\b|^terms\b|^privacy\b|\bcandidate\b|play protect'
                      r'|\bevidence\b|\bnot changed\b|\breverses\b|\bexample\b|^this update|\bsuites?\b|^unchanged'
                      r'|\bnotice \d|^before$|^what \d|^not yet$', re.I)
CODE_WORD = re.compile(r'[A-Z][a-z]+[A-Z]|[_.(]|^[a-z]+[A-Z]|^[A-Z_]{3,}$')


def fail(message):
    sys.exit('build-changelog: ' + message)


def vkey(version):
    return tuple(int(n) for n in version.split('.'))


def clean(text):
    """Plain words: no parenthesised code names, no code spans that name code, no Markdown emphasis."""
    text = re.sub(r'\s*\([^()]*`[^()]*\)', '', text)  # "(`Foo.bar`, `baz`)"
    text = re.sub(r'\s*\((?:candidate|not released)\)', '', text, flags=re.I)
    text = re.sub(r'\s*\(([\w.]+)\)', lambda m: '' if CODE_WORD.search(m.group(1)) else m.group(0), text)
    text = re.sub(r'`([^`]+)`', lambda m: m.group(1), text)
    text = re.sub(r'\*\*|__', '', text)
    text = re.sub(r'\s+([,.;:])', r'\1', re.sub(r'\s{2,}', ' ', text)).strip(' ;,')
    return text


def releases(notes):
    """[(version, headline, [points])], newest first, as RELEASE_NOTES.md lists them."""
    out = []
    for block in re.split(r'^(?=## )', notes, flags=re.M):
        lines = block.split('\n')
        head = VERSION.match(lines[0])
        if not head or re.search(r'not released', head.group(2), re.I):
            continue
        leads = [m.group(1) for line in lines[1:] for m in [LEAD.match(line)] if m]
        if not leads:
            leads = [m.group(1) for line in lines[1:] for m in [SUBHEAD.match(line)] if m]
        points = []
        for lead in leads:
            if any(CODE_WORD.search(word) for word in re.findall(r'`([^`]+)`', re.sub(r'\([^()]*\)', '', lead))):
                continue  # a point about code by name
            point = clean(lead).rstrip('.').strip()
            if len(point) < 4 or point[0] in '"“' or point.endswith(':') or point.endswith('?') or INTERNAL.search(point):
                continue
            if point not in points:
                points.append(point)
        headline = clean(head.group(2))
        out.append((head.group(1), headline[:1].upper() + headline[1:], points))
    return out


def history_dates(repo):
    """{version: YYYY-MM-DD} when each version's heading was first committed to RELEASE_NOTES.md."""
    try:
        shallow = subprocess.run(['git', '-C', str(repo), 'rev-parse', '--is-shallow-repository'],
                                 capture_output=True, text=True, check=True).stdout.strip() == 'true'
        if shallow:
            subprocess.run(['git', '-C', str(repo), 'fetch', '--quiet', '--unshallow'], capture_output=True)
        log = subprocess.run(['git', '-C', str(repo), 'log', '--reverse', '--format=\x01%cs', '-p', '--unified=0',
                              '--', NOTES], capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return {}
    dates, day = {}, None
    for line in log.split('\n'):
        if line.startswith('\x01'):
            day = line[1:]
            continue
        head = VERSION.match(line[1:]) if line.startswith('+') else None
        if head and day:
            dates.setdefault(head.group(1), day)
    return dates


def page_dates():
    """Dates the page already shows, kept when git history can't give them."""
    if not TARGET.is_file():
        return {}
    found = re.findall(r'<h3><a href="#v([\d-]+)">.*?<time datetime="(\d{4}-\d\d-\d\d)"',
                       TARGET.read_text(encoding='utf-8'))
    return {anchor.replace('-', '.'): day for anchor, day in found}


def long_date(day):
    date = datetime.date.fromisoformat(day)
    return f'{date.day} {date:%B %Y}'


def build(repo):
    source = repo / NOTES
    if not source.is_file():
        fail(f'{source} not found; pass --app-repo or set OFFER_FILTER_APP_REPO')
    release = json.loads((SITE / 'assets/release.json').read_text(encoding='utf-8'))
    published = release['versionName']
    listed = [r for r in releases(source.read_text(encoding='utf-8')) if vkey(r[0]) <= vkey(published)]
    if not listed or listed[0][0] != published:
        fail(f'{NOTES} has no section for {published}, the version assets/release.json offers')
    dates = {**page_dates(), **history_dates(repo)}
    if release.get('date'):
        dates[published] = release['date']

    body, series = [], None
    for version, headline, points in listed:
        minor = '.'.join(version.split('.')[:2])
        if minor != series:
            if series:
                body.append('</section>')
            series = minor
            body.append(f'<section aria-labelledby="series-{minor.replace(".", "-")}">')
            body.append(f'<h2 id="series-{minor.replace(".", "-")}">Version {minor}</h2>')
        anchor = 'v' + version.replace('.', '-')
        when = (f' <time datetime="{dates[version]}">{long_date(dates[version])}</time>'
                if version in dates else '')
        latest = ' <span class="changelog-latest">Latest</span>' if version == published else ''
        body.append(f'<article class="changelog-release" id="{anchor}">')
        body.append(f'<h3><a href="#{anchor}">{version}</a>{latest}{when}</h3>')
        body.append(f'<p class="changelog-headline">{legal.inline(headline)}</p>')
        if points:
            body.append('<ul>' + ''.join(f'<li>{legal.inline(p)}</li>' for p in points) + '</ul>')
        body.append('</article>')
    body.append('</section>')

    meta = {'title': 'Changelog', 'description': 'What changed in each version of Offer Filter, the independent '
                                                 'Android offer filter for Dashers, newest first.'}
    intro = (f'<p class="legal-meta">Every published version, newest first. You have the latest when the app’s '
             f'Settings shows {published}; it updates itself. The developer’s full notes, with every detail, are '
             f'<a href="{NOTES_URL}">on GitHub</a>.</p>')
    note = f'dasher-offer-filter/{NOTES}'
    text = legal.page('changelog', meta, 'What’s new in Offer Filter', intro, '\n'.join(body), note)
    text = text.replace('tools/build-legal.py', 'tools/build-changelog.py', 1)
    return text.replace('<main id="main" class="doc legal">', '<main id="main" class="doc legal changelog">', 1)


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--app-repo', type=pathlib.Path, default=None, help='app repository checkout')
    parser.add_argument('--check', action='store_true', help='compare only; exit 1 when the page is out of date')
    args = parser.parse_args()
    repo = args.app_repo or pathlib.Path(os.environ.get('OFFER_FILTER_APP_REPO') or SITE.parent / 'dasher-offer-filter')
    text = build(repo)
    current = TARGET.read_text(encoding='utf-8') if TARGET.is_file() else ''
    if current == text:
        print('current changelog/index.html')
        return
    if args.check:
        print('out of date: changelog/index.html')
        sys.exit(1)
    TARGET.parent.mkdir(exist_ok=True)
    TARGET.write_text(text, encoding='utf-8')
    print('wrote changelog/index.html')
    day = json.loads((SITE / 'assets/release.json').read_text(encoding='utf-8')).get('date')
    sitemap = SITE / 'sitemap.xml'
    if day and sitemap.is_file():
        old = sitemap.read_text(encoding='utf-8')
        new = re.sub(r'(<loc>https://offerfilter\.org/changelog/</loc><lastmod>)[\d-]+', r'\g<1>' + day, old)
        if new != old:
            sitemap.write_text(new, encoding='utf-8')
            print('wrote sitemap.xml (changelog lastmod ' + day + ')')


if __name__ == '__main__':
    main()
