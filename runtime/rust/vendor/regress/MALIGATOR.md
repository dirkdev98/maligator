# Vendored files

The crate keeps the library, the Unicode generator and the licenses. Upstream's
tests, performance notes, formatter config and lockfile are left out because the
runtime never builds or runs them.

# Unicode data

The runtime uses the published Regress 0.12.0 sources with Unicode 18 tables.
The upstream generator comes from commit
`aae35dee1596cc9a9caaad2425b088081c09e5d5`; its local changes accept an input
directory, check formatting failures and skip upstream's generated tests.

Regress's published tables predate Unicode 18, including simple case-folding
equivalences used by ECMAScript regular expressions. Keep the backend's folding,
uppercase, character properties, scripts and string properties on the same Unicode
version as the runtime's string transforms.

Extract the official [Unicode 18 UCD archive](https://www.unicode.org/Public/18.0.0/ucd/UCD.zip)
and add the [emoji sequences](https://www.unicode.org/Public/18.0.0/emoji/emoji-sequences.txt)
and [emoji ZWJ sequences](https://www.unicode.org/Public/18.0.0/emoji/emoji-zwj-sequences.txt)
at its root. Regenerate with:

```sh
node scripts/generate-regress-unicode.ts /path/to/ucd-18.0.0
```

The command verifies the pinned input hashes before running the generator. Build
output uses a disposable directory outside the runtime's Rust source tree.
The upstream MIT and Apache licenses apply to the backend; Unicode data uses the
license in `runtime/vendor/unicode/LICENSE.txt`.

# Matcher allocation ownership

The local backtracking backend can return empty stack, loop and capture-state
capacity to a caller-owned scratch object. Rebinding clears every initialized
subject position before changing its lifetime. The runtime bounds retained
capacity separately for byte and UTF-16 execution and accounts it to the owning
VM. A live byte iterator still resumes consecutive matches over the same
immutable subject; discarded iterators return only empty capacity.

Compiled named-group strings are shared with successful matches. Match ranges
remain independently owned so a later execution cannot mutate an earlier result.
The compiled regex also exposes capture names with their numeric indices in source
order, including duplicates. Result construction can select the numeric capture
directly, preserving named-index identity without requiring an owned engine match.

The runtime returns the preceding result's capture-range vector to the next
execution only after its C consumer has finished. The matcher transfers that
vector into the new owned result or drops it before returning without a match.
Previously materialized JavaScript results retain their own strings and indices.

# Start positions

Upstream skips start predicates whenever the `utf16` feature is on. The local
backend keeps the start anchor for every encoding, so a `^` pattern without the
`m` flag tries only its first position. Byte inputs also search with the byte
predicates: they hold UTF-8 first bytes, and Maligator's byte inputs are ASCII,
where that byte is the code unit itself. UTF-16 and UCS-2 inputs map each
position's first code point through the same first-byte predicate, and return to
the ordinary search when the predicate admits most positions.

A pattern whose first characters admit any start can still require a literal a
bounded number of code units after it, as `(^|[^\\])"/Date\(` requires `"/Date(`
after zero or one unit. Outside Unicode mode, the start predicate records the
longest such run of exact characters in the top-level sequence. ASCII and UCS-2
inputs search for it and try only the starts that place it within its offset range;
other inputs and Unicode patterns search as before. Backreferences, lookarounds,
string sets and unbounded repetition end the analysis, so later literals are not
used. A literal found at nearly every start falls back to the ordinary search.

# Duplicate named groups

A backreference to a name that several groups share lowers to a concatenation of
backreferences rather than upstream's alternation. Only one of the groups can have
matched, and an unmatched group's backreference matches empty, so the
concatenation matches that group's text. The alternation let an earlier, unmatched
group's empty match win.

# Lazy single-character repetition

Upstream finds how far a lazy single-character loop such as `[^]*?` or `.*?` could
reach before it tries the continuation, which scans the rest of the subject even
when the continuation matches a few characters later. The local backend records
the loop's position and its remaining count instead, and each backtrack matches one
more body character with the loop's own matcher. A body that stops matching ends the
loop's alternatives, and a surrogate pair advances as one character in Unicode mode.

# Lookaround backtracking

Nested assertions use the matcher's existing backtrack allocation. Each
assertion pushes an exhaustion sentinel that prevents it from backtracking into
the enclosing match. Returning from the assertion discards its alternatives.
A successful positive assertion gives the enclosing match undo entries for
its captures, so backtracking past the assertion still restores them.
