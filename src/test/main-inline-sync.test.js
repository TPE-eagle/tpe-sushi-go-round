import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'

// The quick-dial search helpers are hand-mirrored between
// src/utils/flightUtils.js and main.js (CLAUDE.md's dual-copy convention: the
// app bundle stays self-contained, the utils copy is what unit tests import).
// That split has a blind spot — every behavioural test below the utils copy
// stays green while main.js drifts, and the drift only shows up in a browser.
// logo.test.js already guards the two inline LITERALS; this file guards the
// search FUNCTIONS the same way: for each mirrored name, the two source texts
// must be identical once `export `, whole-line comments and blank lines are
// removed. Inline (end-of-line) comments are compared too — copy the
// function verbatim.
//
// A rename or reformat makes the extraction fail loudly with a message
// naming the function; update this guard then, don't skip the check.
const MIRRORED = [
    'normalizeFlightQuery',
    'flightDigits',
    'codeshareNumbers',
    'rankFlightMatch',
    'matchFlights',
    'codeshareMatchLabel',
    'searchFlights',
    'pickSearchHits',
    'windowStartForMode',
    'filterFutureFlights',
    'isCancelledFlight',
    'alreadyFlown',
]

const FILES = { utils: 'src/utils/flightUtils.js', app: 'main.js' }

// `function name(` through the first line that is a lone `}` at column 0 —
// every body in both files is indented, so that is the function's own close.
function functionSource(file, name) {
    const src = readFileSync(file, 'utf8')
    const match = src.match(new RegExp(`^(?:export )?function ${name}\\([\\s\\S]*?^\\}`, 'm'))
    expect(
        match,
        `${file}: function ${name}() was not found by this guard's regex — renamed or reformatted? ` +
        'Update the guard in src/test/main-inline-sync.test.js, don\'t skip the check.'
    ).not.toBeNull()
    return match[0]
        .replace(/^export /, '')
        .split('\n')
        .filter(line => line.trim() !== '' && !/^\s*\/\//.test(line))
        .map(line => line.replace(/\s+$/, ''))
        .join('\n')
}

describe('main.js inline search helpers stay in sync with src/utils/flightUtils.js', () => {
    it.each(MIRRORED)('%s is the same function in both files', name => {
        expect(functionSource(FILES.app, name)).toBe(functionSource(FILES.utils, name))
    })
})
