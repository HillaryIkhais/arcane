# Design directions — KORIN / SLEW / INTENTRA

Three different visual identities for three different products. No shared palette, no shared
typeface pairing, no shared layout logic. Each one is derived from the product's *subject
matter*, not from a generic dashboard template.

The failure mode this document exists to prevent: all three products shipping as the same
near-black surface with a cyan accent, the same 8px rounded card, the same `1️⃣ 2️⃣ 3️⃣`
numbered-card scroll. That was the previous state of KORIN and SLEW — their stylesheets were
byte-identical.

---

## SLEW — exitability for a perp position

**Subject.** A trader has a stop-loss. It triggered. The venue turned it into a market order.
Whether that order *can* fill is a question about the shape of the order book, not about the
price. SLEW's job is to make the shape of the book, the stop threshold, and the size of the
position occupy the same picture — because the failure is a mismatch between three things that
are normally shown in three different places.

**Audience.** Active crypto/perp traders. They read numbers fast, they distrust dashboards that
hide the number behind a traffic light, and they are suspicious of anything that claims to
predict. Density is a feature. Trust comes from showing the raw book and the arithmetic, not
from a grade.

**Primary job.** Make *uncovered exposure* impossible to miss.

---

### Direction A — Bathymetric (CHOSEN)

The order book as a **cross-section of terrain**. Bids are solid mass under the price axis. The
stop trigger is a waterline. The position is a block of your size sitting on the terrain. When
the book is deep, your block is fully embedded in bid mass; when the book thins, the block
straddles the waterline and the part above it is **still exposed**. The terrain erodes as the
book changes, so deterioration is the visual, not a badge that says "deteriorated".

- **Concept:** a sounding instrument. Depth is measured, not scored.
- **Palette (6):**
  | Role | Hex | Use |
  |---|---|---|
  | Abyss | `#050D14` | page ground |
  | Shoal | `#0E2029` | panels, book background |
  | Phosphor | `#37E2D0` | executable liquidity (the good) |
  | Amber | `#FFB000` | the stop waterline, the threshold |
  | Alarm | `#FF4D5E` | uncovered exposure, the failure |
  | Bone | `#E6E1D4` | type |
- **Type:** `Space Grotesk` (display, 500/700) + `IBM Plex Mono` (every number, hash, price).
  Numbers are the product — they get the mono, always.
- **Layout:** full-bleed dark instrument. A single centred **depth canvas** is the focal point —
  it occupies the full viewport width and about half the height. Controls sit in a thin rail
  above it; the verdict numbers sit in a single row beneath it. The market-wide audit is a
  separate, quieter view, not the top of the page.
- **Signature graphic:** the **depth canvas** — a canvas-rendered bid/ask mass profile with the
  stop as a horizontal amber waterline, the position drawn as a notched block anchored at the
  trigger, and the unfilled remainder rendered in alarm red above the waterline. Animated on
  refresh: the terrain re-forms, and the red remainder visibly grows when depth falls away.
- **Motion:** the terrain re-forms on refresh (one orchestrated 400ms interpolation); the
  uncovered remainder pulses only while it is non-zero. No scroll reveals, no stagger.
- **Why:** it puts the three quantities that determine the answer in one image, in the position
  the trader already thinks in. A trader looking at this *understands the failure* without
  reading a sentence, and it cannot be screenshotted into looking generic.

### Direction B — Assay Strip

A laboratory printout. The order book is a horizontal strip of stacked level bars, printed on a
warm off-white receipt with a monospaced typeface, a perforated left edge, and a wax/ink stamp
marking the verdict (`FULLY EXECUTABLE` / `PARTIALLY COVERED` / `NOT EXECUTABLE`). Numeric
results are typeset like a lab report with ruled columns.

- **Palette:** paper `#F4F1E8`, ink `#151515`, rule `#C9C3B4`, seal green `#1F6F4A`,
  oxide red `#9E2B25`, blue-black stamp `#1B3A6B`.
- **Type:** `Newsreader` (display) + `IBM Plex Mono` (all data) + `Inter` (body).
- **Layout:** one continuous receipt column, centred, 720px max, with a detachable-strip edge.
- **Signature:** the perforated stamp. Every verdict is a physical ink stamp on the receipt.
- **Why not:** it is beautiful and distinctive, but it hides the *shape* of the book — the whole
  point of SLEW is that a shallow book is visually shallow. A stack of bars reverts to a table.

### Direction C — Split Terminal

A dual-pane trading terminal in the lineage of a professional execution screen: left pane is the
raw book ladder (price / size / cumulative), right pane is the position and its exit ladder.
Monochrome amber phosphor on black, dense 11px type, keyboard-driven selection.

- **Palette:** black `#000`, phosphor amber `#FFB000`, dim amber `#7A5200`, green `#00D26A`,
  red `#FF3B30`, paper white `#F2F2F2`.
- **Type:** `IBM Plex Mono` throughout, `IBM Plex Sans` for prose.
- **Layout:** fixed two-column, no scrolling.
- **Signature:** the two panes share a cursor — hovering a book level highlights the size it
  contributes to your exit, on the right pane.
- **Why not:** the amber-on-black phosphor look is the single most imitated trading aesthetic
  there is. It would read as "crypto dashboard", not as a product with an idea. It also fails
  the mobile requirement.

---

## KORIN — payment gated on evidence

**Subject.** An employer wants to pay an AI agent for work. The agent claims the work is done.
The thing that decides payment is not the agent's word, and not the employer's trust — it is a
**pinned acceptance procedure** and the **evidence that it ran**. KORIN's subject is therefore
not "a dashboard"; it is an **assay office**. Work goes in. It is tested against a procedure
that was fixed before the work started. It either earns a seal or it does not.

**Audience.** An employer (a human, or a team lead) who is about to release money to software
they did not write. Also a judge, who wants to verify the mechanism in 60 seconds. Trust comes
from *legibility of the comparison*, not from confidence of the tool.

**Primary job.** Make the comparison between *what was promised* and *what actually ran* the
visual focal point.

---

### Direction A — Assay Office (CHOSEN)

Light, paper, editorial. The acceptance workflow is a **specimen sheet** with a physical seal.
The evidence is a specimen placed under a loupe. When the workflow hash matches what was pinned,
a seal is pressed onto the sheet and the sheet is payable. When it does not match, the seal
**tears**: the pinned hash and the observed hash sit on either side of a jagged fracture line,
and the payable total is struck through.

- **Concept:** industrial editorial / certificate of analysis. Paper, ink, one stamp.
- **Palette (6):**
  | Role | Hex | Use |
  |---|---|---|
  | Paper | `#F3F0E7` | ground |
  | Ink | `#14110E` | type, rules, borders |
  | Oxidised | `#2E6F6A` | verified seal, passing evidence |
  | Vermillion | `#C8361F` | the broken seal, refusal |
  | Brass | `#A8802A` | the pinned/reference value |
  | Faded | `#8C8578` | secondary text, metadata |
- **Type:** `Instrument Serif` (display, large) + `IBM Plex Mono` (hashes, commit SHAs, amounts)
  + `Inter` (body). The serif carries the editorial voice; the mono carries the facts.
- **Layout:** an off-centre editorial spread. A wide left column holds the *specimen* (the
  evidence object); a narrower right column holds the *ledger* (what was pinned, what was
  observed, what was paid). Hard 2px ink rules instead of shadows. No rounded corners anywhere.
- **Signature graphic:** the **seal** — a circular assay stamp with the workflow hash set in
  its ring, rendered as SVG with a distressed edge. In the failing state the ring is split by a
  jagged fracture and the two halves rotate apart; the verdict word (`VERIFIED` / `TAMPERED`)
  is set in the stamp's own type, slightly rotated, in vermillion.
- **Motion:** the seal presses down (scale + rotate settle, 220ms) on a verified verdict; on a
  tampered verdict it splits into two halves that separate and drop. One motion per state
  change, no decoration.
- **Why:** paper + seal + a fracture line is the most legible possible encoding of "this
  document is authentic / this document is not". It is light, which no other product here is,
  which alone guarantees it cannot be mistaken for the others. It also reads as *serious
  financial process*, which is exactly what a judge wants before releasing money.

### Direction B — Machine Shop

Dark steel, blueprint cyan, a machine-shop control panel. The workflow is a pinned blueprint
drawing; the submission is a part mounted on a jig; the comparison is a CMM (coordinate
measuring machine) probe sweep that either finds the part within tolerance or does not.

- **Palette:** gunmetal `#15191C`, steel `#232A30`, blueprint `#4FC3F7`, tolerance green
  `#4CAF50`, alarm `#FF5252`, chalk `#CFD8DC`.
- **Type:** `Chakra Petch` (display) + `IBM Plex Mono` (data).
- **Layout:** a dark instrument grid with a large central viewport.
- **Signature:** the probe sweep — a caliper arm that sweeps the evidence object and lands on
  either a green tolerance field or a red deviation field.
- **Why not:** it is the second-darkest, most "crypto dashboard" direction of the set, and the
  caliper metaphor is theatre. The comparison itself is a *hash equality check* — it does not
  need a machine to dramatise it.

### Direction C — Court Record

A litigation exhibit. The workflow file is Exhibit A, the submission is Exhibit B, and the
verdict is a court ruling. Serif body text, numbered paragraphs, a ruled margin, an official
stamp block at the bottom with a case number, filing date, and a clerk's line.

- **Palette:** court paper `#FAF7F0`, ink `#1A1A1A`, red ruled margin `#B03A3A`, filing blue
  `#1F3B73`, seal brown `#6B4F3A`, grey `#7A7A7A`.
- **Type:** `Libre Baskerville` (display/body) + `Courier Prime` (exhibits, hashes).
- **Layout:** single wide page with a red vertical rule at the left margin, exhibits stacked as
  numbered sections, a ruling block pinned at the bottom.
- **Signature:** the ruling block — a bordered stamp that physically overwrites the amount.
- **Why not:** litigation framing implies dispute, which is wrong. KORIN's normal case is a
  clean pass. It also puts the verdict in the wrong place — at the bottom of a document, rather
  than at the point of comparison.

---

## INTENTRA — delegated budgets for agent teams

**Subject.** A team lead has one treasury and several AI agents. The lead can hand a slice to
an agent, and an agent can hand a slice of its slice to another agent. The failure is
**double-commitment**: two agents each being told they own the same money. The subject is
therefore **envelopes of money** — a physical, countable, divisible thing with an owner and a
remaining balance — arranged in a **hierarchy**.

**Audience.** A team lead or treasury operator who is accountable for money moving to software.
They are technical, they want to see the invariant, and they want an overcommit attempt to be
obviously, structurally refused.

**Primary job.** Make the aggregate reservation invariant **visible and structural**, so an
overcommit is seen as *physically impossible* rather than *rejected by a rule*.

---

### Direction A — Treasury Envelope (CHOSEN)

Neo-brutalist treasury. Hard 3px black borders, zero border radius, solid offset shadows, and
oversized type. Each capability node is an **envelope**: a horizontal bar of the node's budget,
split into three visually distinct zones — **spent** (solid), **reserved for children** (hatched),
**free** (empty outline). An overcommit attempt is drawn as a bar that physically overflows the
envelope and is cut off by a hard stop at the boundary, with the violated invariant written on
the overflow.

- **Concept:** a treasury as physical stationery. Brutal, flat, honest, no gloss.
- **Palette (6):**
  | Role | Hex | Use |
  |---|---|---|
  | Ink | `#121212` | borders, type, shadows |
  | Paper | `#F1EEE4` | ground |
  | Alloc | `#FF5A1F` | reserved for children (the contested money) |
  | Free | `#1B4DFF` | spendable now |
  | Spent | `#00A651` | already spent |
  | Stop | `#E5121F` | the refusal |
- **Type:** `Archivo Black` (display — oversized, tight) + `Space Mono` (all money and counts)
  + `Inter` (body). Display type is set at 48–96px and is allowed to be loud.
- **Layout:** A left-to-right **treasury board**: a vertical authority spine on the left (the
  owner), and each delegation level as a full-width row beneath it, indented and joined by hard
  elbow connectors. The envelope bar is the row's body. Everything is a hard rectangle on a
  visible 8px grid.
- **Signature graphic:** the **envelope bar** with three zones, plus the **overflow stop** — a
  red hatched block that appears where the attempted allocation exceeded the free zone, with
  the shortfall called out in `Archivo Black`.
- **Motion:** allocation draws in from the left (180ms, no easing curve — it snaps); an
  overcommit shakes the envelope once (6px, 120ms) and the overflow block appears; revocation
  greys the entire subtree in one pass. These are the only three motions.
- **Why:** the envelope makes the invariant *legible without reading*. A judge who sees a bar
  split into spent/reserved/free understands "this agent cannot spend this money" in one
  glance, and understands why an overcommit fails. Neo-brutalism is also the furthest possible
  distance from KORIN's paper-editorial and SLEW's abyssal-instrument, so the three read as
  three different studios.

### Direction B — Vault Ledger

An accounting ledger, ruled and bound. Each capability is a ledger account with debits,
credits, a running balance, and a carried-forward reserve. Aged-paper background, a red vertical
"debit" rule, copperplate numerals, ruled double lines.

- **Palette:** ledger green `#2C4A3E`, ivory `#F5F1E4`, copper `#9A6A3A`, ink `#1C1A17`,
  faded rule `#B8B0A0`, rubric red `#8C2B22`.
- **Type:** `Spectral` (body) + `IBM Plex Mono` (figures) + `Libre Caslon Text` (display).
- **Layout:** a single wide ruled table with sub-rows per capability.
- **Signature:** the running-balance column, where the reserved figure is written in copper
  beneath the balance in pencil-grey.
- **Why not:** it is tasteful and it is *also* a spreadsheet. It loses the tree entirely —
  lineage is the whole mechanism, and a flat table has to draw it separately. It also drifts
  toward KORIN's paper register.

### Direction C — Circuit Envelope

A dark "bus topology" diagram. Agents are nodes on a signal bus; budget flows along the bus as
lit segments; a proposed allocation is a packet that must fit in the available bandwidth, and an
overcommit is a packet that is visibly too large for the segment.
- **Palette:** black `#05070A`, bus green `#00E676`, packet cyan `#00E5FF`, hot amber
  `#FFAB00`, fault red `#FF1744`, steel `#263238`.
- **Type:** `Space Grotesk` (display) + `IBM Plex Mono` (data).
- **Layout:** a full-width node graph.
- **Signature:** the packet routing along the bus, and the fault at the congested segment.
- **Why not:** it is the most attractive of the three and the least trustworthy. The bus
  metaphor implies the budget is *flowing*, when the whole point of INTENTRA is that budget is
  **reserved and cannot move**. The metaphor actively misrepresents the mechanism.

---

## Chosen set

| | KORIN | SLEW | INTENTRA |
|---|---|---|---|
| Direction | Assay Office | Bathymetric | Treasury Envelope |
| Ground | Paper `#F3F0E7` | Abyss `#050D14` | Paper + Ink `#F1EEE4` |
| Accent | Vermillion `#C8361F` | Phosphor `#37E2D0` | Alloc `#FF5A1F` |
| Display | Instrument Serif | Space Grotesk | Archivo Black |
| Data | IBM Plex Mono | IBM Plex Mono | Space Mono |
| Signature | The assay seal | The depth canvas | The envelope bar |
| Motion | Seal press / seal fracture | Terrain re-form / exposure pulse | Snap-draw / shake / grey-out |
| Corners | 0px | 2px | 0px |
| Shadow | none (ink rules) | none (glow only on data) | solid 4px offset, no blur |

No two products share a ground colour, a display typeface, a signature graphic, or a motion
language. The two that share a mono (SLEW, INTENTRA) share it because both are number-first
financial instruments; their display faces, grounds and motion are unrelated.
