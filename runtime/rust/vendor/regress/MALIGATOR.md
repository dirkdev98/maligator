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

The uppercase table follows `Canonicalize` outside Unicode mode, which upper-cases one
code unit at a time: it leaves out a character whose full uppercase in
`SpecialCasing.txt` has several characters, and a non-ASCII character whose uppercase
is ASCII. Case expansion outside Unicode mode uses that table instead of upstream's
simple case folding, so `/k/i` rejects U+212A while `/k/iu` accepts it.

# Pattern syntax

Outside Unicode mode the runtime hands the parser UTF-16 code units, so a quantifier
or a class applies to one half of a surrogate pair. Group names still read a pair as
one character. The parser differs from upstream in these rules:

- `\u{…}` and an escaped surrogate pair are one character only in Unicode mode and in
  group names. Escape digits are hexadecimal digits, without a sign.
- An escape after a lead surrogate escape stays an atom of its own unless it is the
  trail surrogate.
- A quantifier after `\b` or `\B` is a syntax error.
- `\b` in a `v` class is U+0008.
- A negated class escape adds the case variants before it takes the complement.

# Strings of a property or a class

`\p{RGI_Emoji}` and `\q{…}` match the longest of their strings first, in a class and
outside of one. Upstream tries the strings of a property in the order of its table. The
parser turns strings into ordinary nodes: a tree that shares what they begin with, where
one bracket holds all code points that the same strings can follow. A few brackets then
settle a position instead of thousands of strings, and the runtime's own plans know
every node. In a lookbehind the tree begins with the last character, where the match does.

# Error texts

A rejected pattern reaches the program as `Invalid regular expression: /…/: ` and the
parser's text, so the parser uses the words of V8 where it can tell the same reasons
apart.

# Parsing apart from building

`Regex::parse` checks a pattern, and `Regex::from_syntax` optimizes and emits the result.
The runtime checks a pattern when a program makes a RegExp and builds it at the first
match, and derives its own plans from the validated syntax before engine optimization
rewrites it. Code-point plans use the
engine's parsed anchors, Unicode sets and case folding. The public `ir` module
describes that syntax, and `BracketContents::ranges` exposes the inclusive
intervals before inversion so a plan can build its own character tests.

# Matcher allocation ownership

A search borrows empty stack, loop and capture-state capacity from a caller-owned
scratch object and returns it when it ends. Rebinding clears every initialized
subject position before changing its lifetime. The runtime bounds retained
capacity and accounts it to the owning VM. A search writes the offsets of its match and groups into slots the caller owns,
so it allocates nothing for a result. The iterators in `api.rs` still return owned
matches.

The compiled regex exposes capture names with their numeric indices in source order,
including duplicates, so result construction can select the numeric capture directly.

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
other inputs and Unicode patterns search as before. Backreferences, lookarounds and
unbounded repetition end the analysis, so later literals are not used. A literal found
at nearly every start falls back to the ordinary search.

# Literals at the end of the input

A pattern such as `([^/]*?)\.js$` fails on most inputs only after it tried every start.
When every match has to end with the same ASCII characters at the end of the input, the
compiled pattern keeps them, and an input that ends differently is refused before the
search. An optional part, an alternative or a set of characters ends that suffix, and `$`
under the `m` flag gives none. `Regex::rejects_terminal_utf16` implements that check.

# Duplicate named groups

A backreference to a name that several groups share lowers to a concatenation of
backreferences rather than upstream's alternation. Only one of the groups can have
matched, and an unmatched group's backreference matches empty, so the
concatenation matches that group's text. The alternation let an earlier, unmatched
group's empty match win.

# References to an open group

A backreference inside the group it names emits nothing. The group has captured
nothing yet at that point, so the reference matches empty, but the matcher's group data
can hold the end of an attempt it has backtracked out of. Upstream then matches that
text.

# Repetition counts of nested loops

Entering a loop again from an iteration of an outer loop pushes an undo entry for its
count. Upstream resets the count without one, so an alternative left inside the earlier
pass continues with the count of the later one and can exceed the loop's maximum.

# Names of groups in a lookbehind

Group names are stored by group number. A lookbehind is emitted from right to left, and
upstream stores names in that order, which gives its groups each other's names.

# Class sets with neighbouring punctuators

In a `v` class only a doubled punctuator, such as `&&`, is reserved. Upstream refuses any
two reserved punctuators next to each other, such as `[.,]`.

# Lazy single-character repetition

Upstream finds how far a lazy single-character loop such as `[^]*?` or `.*?` could
reach before it tries the continuation, which scans the rest of the subject even
when the continuation matches a few characters later. The local backend records
the loop's position and its remaining count instead, and each backtrack matches one
more body character with the loop's own matcher. A body that stops matching ends the
loop's alternatives, and a surrogate pair advances as one character in Unicode mode.

# Characters an input cannot hold

A single-character loop over a character that byte inputs cannot hold, such as `€?`
on an ASCII subject, matches zero times. Upstream fails the whole match.

# Lookaround backtracking

Nested assertions use the matcher's existing backtrack allocation. Each
assertion pushes an exhaustion sentinel that prevents it from backtracking into
the enclosing match. Returning from the assertion discards its alternatives.
A successful positive assertion gives the enclosing match undo entries for
its captures, so backtracking past the assertion still restores them.

A forward lookahead without captures that is not inside a lookbehind runs in the
enclosing match's loop instead of a nested one. It pushes a barrier that holds its
instruction and position. Its goal drops every entry down to the barrier and continues
at the position the barrier holds. Backtracking that reaches the barrier means that the
body has failed, after which a negative lookahead continues and a positive one keeps
backtracking.

# Quick checks

The backtracker uses quick checks generated after emission to reject
lookaheads and loop exits. A check contains up to eight prefixes,
each with a class for the next character and another for the character after
it. A loop body or exit, a lookahead body and the continuation
of a single-character loop test their check before the matcher pushes or runs
them. A greedy single-character loop retreats to the last position its
continuation admits, and a lazy one advances to the first. When the body and
continuation of a greedy single-character loop start with disjoint classes, or
the continuation always matches, the backtracker tries the continuation once at
the end of the run.

A lookahead often requires a run of one class and then a character outside it, as
`(?=[\w.]+@)` does, and most text has such a run almost everywhere but rarely the
character that ends it. Its prefixes therefore also hold that requirement, and the check
follows the run past the second character: the first character outside the run decides.
It gives up after sixteen characters and then admits the position, so a check stays
constant work and the lookahead itself decides. When more prefixes need a run than a
check can hold, all of them give theirs up.

A chain of alternatives that reads forwards becomes one switch. It holds the prefixes
of all its branches, each a bit in source order, so one lookup of the next two
characters gives the branches worth trying. The first one runs, and one backtrack entry
holds the rest. When the prefixes do not fit in the switch, the branches with the most
prefixes merge theirs, which admits more but never rejects a possible match. A longer
chain continues in the switch that its last branch starts with.

Byte inputs run a single-character loop without decoding when its body is every
character, all but one to three ASCII characters, or a class with an ASCII bitmap. A
lazy loop over such a body walks to the next position its continuation admits in one
scan.

A loop over alternatives can scan a run of consecutive ASCII characters that are each a
whole iteration for one alternative and with which neither another alternative nor the
code after the loop can start, such as the unescaped characters of a string literal. An
alternative may first refuse characters with a negative lookahead. When an iteration
clears captures, the scan leaves the last character to an ordinary iteration. The exit
does not count for a greedy loop that ends the pattern, because the last place to leave
it always matches. The scan leaves one undo entry for the run and resumes ordinary
matching at the next possible branch or repetition limit. Byte inputs scan bytes. UTF-16
and UCS-2 inputs scan code units below 0x80, each a whole character in both modes, and
end the run at the first other unit, whose class membership the analysis does not decide,
so mostly-ASCII text in two-byte strings takes the same path as byte subjects.

When a match that opens with an unbounded single-character loop fails, it also fails from
every later start in the same run: the loop could have reached each place where the later
one leaves it. The search continues after the run, which keeps patterns such as
`\s+(?:\n|$)` linear on long runs. A backreference can depend on where the match started,
so patterns with one try every start.

The analysis follows the instructions, so a class is as case-aware as the matcher
that emitted it. Classes are exact for ASCII, and every other character is one
member, so a check never rejects a non-ASCII character a branch could match.
Captures, `^`, word boundaries, lookbehinds and negative lookaheads are
transparent; `$` admits only the end of input, or a line terminator with the `m`
flag; a positive lookahead intersects its body with what follows it.
Backreferences, cycles along the current path and exhausted analysis fuel admit
anything. A check that admits most ASCII pairs is dropped because testing it costs
more than it saves. Checks only apply to instructions that read forwards, so the
instructions a lookbehind runs backwards keep none.

A pattern with no start predicate gets one from the same analysis when that
limits its first character to at most half of ASCII, plus possibly every
non-ASCII character. Non-ASCII
characters map to every UTF-8 lead byte, as the wide searches map them, so a byte
search never stops inside a character.

# Dispatch

After the analysis, a jump to an instruction that only goes elsewhere becomes that
instruction, so a branch ends its alternation, iteration or match in one step.

`find_byte` looks for the first byte in or outside a class. On AArch64 it tests sixteen
bytes at a time with a table lookup, and elsewhere one by one. The runtime uses it for the
patterns it matches without the backtracker as well, and `find_unit` does the same for
UTF-16 units, where one bit stands for every unit past a byte.

# Loop state undo entries

Entering a loop saves the loop's iteration count and entry position for
backtracking. When the most recent backtrack entry already saves the same loop,
backtracking restores the older state right after the newer one, so the newer
state is never observed and the backend skips its push. A loop whose iterations
leave no alternative, such as one whose exit check rejects every position it
passes, then keeps one entry instead of one per iteration.
