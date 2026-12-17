# Matched projection backlog observations (redemeine-50t2.38)

Harness `bbb1e369829da2dadf2601cb16c47650b800f0e9`, clean. See the [pinned runbook](../../../../docs/architecture/projection-historical-controls.md) for historical commands. The live 73-cell plan cannot replay this 88-cell order or its resume ordinals. Use `mise exec node@24.21.0 -- bash` with pnpm 11.9.0. Rabbit 4.1.4 classic and three co-located Mongo members, primary wire proxy, Linux x86-64, Ryzen 7 9800X3D, 16 logical CPUs. No competing Docker stack at launch. This is a shared desktop, not a dedicated performance host.

## Design and limits

- Mongo 8 primary, 6 replication. Per major: 88 cases forward then reverse; 50 drained warmups and 500 measured per trial. Each trial has a fresh process, queue and database. Single short batches with two repetitions, not independent hosts or a soak. No significance, capacity, production P/width, general recovery or indexed-retirement claim.
- Direct traffic: 50 independent streams, 50 sharing one target, or one hot stream. Measured Rabbit bodies total 180550, 177700 and 179402 bytes respectively. Same deterministic payload digest and target set within each shape. Per-ACK Mongo bytes are request + reply OP_MSG, excluding setup, hello and replication. Not end-to-end network usage.
- Compare **indexed / serial / window** for one definition; **pair / parallel / chain** for two. Serial and pair = D1 A1; window and chain = D2 A1; parallel = D1 A2. Indexed includes authoritative source validation and coverage, no periodic tail. Greenfield trusts delivery and tracks target-local progress. Same durable count fold does not imply the same guarantees. No comparison of two definitions to one as equivalent work.
- P50 (credit 50) tables: callback→local ACK; greenfield queue to decode; dispatch from decode start (indexed: callback) to first execution; execution through final direct view update success (indexed: coordinator call); finish to local ACK. Subintervals differ and p99s cannot be added. Fallback controls have no separate execution clock. `0.0` can be a rounded nonzero wait.
- Slots = peak decode-to-ACK occupancy (indexed: callback-to-ACK). Contexts = peak concurrent direct view find-to-update spans (indexed: coordinator calls). Updates = peak outstanding driver view update commands, **not** simultaneous server execution. Proof runs separately hold Mongo updates and require active `currentOp` on distinct sessions for independent window and parallel siblings. Memory is process sampling including harness; `ab` (array buffers) overlaps external memory.

## Findings

All 352 matrix cells drained with 550 individual ACK observations and matching frame counts each, zero ready/dead/consumer at the end, and passed the durable oracle. The D2 fallback controls all showed one slot. Independent D2 and sibling A2 showed two outstanding updates in every eligible trial; shared/hot D2 showed two slots but never two simultaneous outstanding view updates. Indexed P50 on shared and hot showed 50 callbacks but only one outstanding view update. Counterbalancing exposes variability; no trials were removed.

- Independent D2 vs D1 with one definition: median same-credit ratio 1.84× on Mongo 8 and 1.75× on 6. Shared/hot were near parity; D2 did not remove the conflict. With two definitions, A2 vs A1 improved observed rates across all shapes (median ratios 1.35–1.41×). This is not a D2 A2 experiment.
- Direct P50 independent, one definition: 2 OP_MSG pairs / ~1836 bytes per delivery vs indexed 22 / ~25114. D2 did not reduce that greenfield work. Shared markers made views bigger. The separate-progress, history and joined controls do not match the direct guarantee or physical work.
- Additional credit can mostly add wait. Independent D2 callback→ACK p99 at P2 was 3.1–3.5 ms (8), 3.0 ms (6); P50 was 54.4–55.0 and 56.4–61.2 ms. Do not infer a latency improvement from aggregate throughput. Outliers include Mongo 8 independent P50 chain p99 463 ms and Mongo 6 shared P50 window p99 267 ms.

### Contention and sensitivity

The host was also running desktop applications and swapping. Mongo 8 reverse independent P2/P1 overlapped a desktop process burst (5 s I/O wait rose to 33–72% at the end). All original values remain below. After a 12 s sample with 93% mean idle and 0% I/O wait, reran that entire ten-cell suffix separately with `BACKLOG_FROM=167 BACKLOG_PORT=38488` and otherwise identical Mongo 8 matrix command, fresh stack. Peak sampled I/O wait 3%. In column order below, independent P2 was 184 / 437 / 893 | 295 / 407 / 514 ACK/s; P1 was 116 / 517 / – | 280 / 398 / –. These do not replace the primary measurements. Mongo 6 started after 92% mean idle and 0% I/O wait; a 29% wait sample coincided with the first indexed P1 case, not sustained. Raw local receipts and host logs in `/tmp/opencode/38` (not repository inputs); suffix `m8r.jsonl` SHA-256 `e429db44b6da7671bd36caca76e467d4b3229813d0aff1b7b045f77e5bf4684b`.

## Mongo 8.0.14

ACK/s, forward / reverse, rounded to integers. One definition before the divider; two after it.

```text
shape     P    indexed     serial     window  |       pair   parallel      chain
disjoint  1     112/83    492/424          –  |    290/251    381/359          –
disjoint  2    184/160    563/471    846/830  |    285/257    391/398    487/473
disjoint 10    340/340    520/541   948/1032  |    291/267    396/387    510/493
disjoint 25    387/387    543/536   980/1033  |    288/256    396/378    496/495
disjoint 50    414/366    525/507    974/958  |    277/280    394/381    504/373
shared    1    111/102    490/461          –  |    285/260    396/362          –
shared    2    181/134    531/457    529/496  |    289/281    392/368    295/272
shared   10    318/304    540/485    537/495  |    289/270    407/365    296/277
shared   25    307/282    510/498    520/531  |    286/291    401/392    285/286
shared   50    309/311    523/539    524/519  |    287/286    394/392    295/287
hot       1    112/112    488/489          –  |    277/286    388/386          –
hot       2    150/162    519/513    528/541  |    290/289    397/393    308/293
hot      10    163/143    534/536    524/548  |    285/284    380/397    289/299
hot      25    160/155    531/528    525/529  |    288/288    387/399    289/281
hot      50    155/156    538/521    529/526  |    293/283    385/353    291/295
```

Across 88 cells, median absolute round difference / pair mean was 3.1%, maximum 30.0%.
Median same-round rate ratios (minimum–maximum across credits and rounds):

| candidate / control | independent | shared | hot |
|---|---|---|---|
| serial / indexed | 1.56 (1.27–5.11) | 1.75 (1.60–4.51) | 3.43 (3.17–4.35) |
| window / indexed | 2.73 (2.35–5.19) | 1.70 (1.63–3.70) | 3.39 (3.22–3.82) |
| window / serial | 1.84 (1.50–1.93) | 1.01 (0.96–1.09) | 1.01 (0.98–1.05) |
| parallel / pair | 1.40 (1.32–1.55) | 1.37 (1.31–1.41) | 1.35 (1.25–1.40) |
| chain / pair | 1.78 (1.33–1.94) | 1.01 (0.97–1.03) | 1.01 (0.98–1.06) |

P50 stress endpoint, min–max of the two trials. Times are p99 ms; command and byte counts per measured ACK; RSS MiB.

| shape | variant | receive→ACK | queue | dispatch | execution | finish→ACK | pairs | bytes | RSS | slots : contexts : updates |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| disjoint | indexed | 140.8–204.8 | - | 59.00–72.89 | 85.8–134.9 | 0.01 | 22.00 | 25114 | 272–335 | 50 : 50 : 36 |
| disjoint | serial | 104.6–106.8 | 102.4–104.5 | 0.19–0.20 | 2.1–2.2 | 0.05 | 2.00 | 1836 | 171–172 | 1 : 1 : 1 |
| disjoint | window | 54.4–55.0 | 52.2–52.9 | 0.20–0.22 | 2.7–2.8 | 0.04–0.56 | 2.00 | 1836 | 177–178 | 2 : 2 : 2 |
| disjoint | pair | 192.9–211.9 | 189.3–208.4 | 0.17–0.18 | 4.2–7.1 | 0.04 | 4.00 | 3676 | 175 | 1 : 1 : 1 |
| disjoint | parallel | 140.2–145.8 | 137.6–143.0 | 0.21–0.23 | 3.4–3.5 | 0.04 | 4.00 | 3676 | 189 | 1 : 2 : 2 |
| disjoint | chain | 109.6–463.0 | 105.5–459.1 | 0.21–0.22 | 5.1–6.3 | 0.78–0.86 | 4.00 | 3676 | 176–187 | 2 : 2 : 2 |
| disjoint | history | 127.6–129.0 | 125.1–126.5 | - | - | - | 4.00 | 3687 | 174 | 1 : - : - |
| disjoint | separate | 194.2–199.3 | 190.6–195.5 | - | - | - | 6.00 | 4596 | 170–172 | 1 : - : - |
| disjoint | both | 207.5–212.3 | 203.8–208.4 | - | - | - | 7.00 | 5894 | 173–182 | 1 : - : - |
| shared | indexed | 241.4–243.6 | - | 49.48–50.48 | 207.5–214.2 | 0.01 | 22.00 | 27807 | 326–328 | 50 : 50 : 1 |
| shared | serial | 101.4–104.1 | 99.5–102.3 | 0.19 | 2.2–2.3 | 0.05 | 2.00 | 3180 | 173 | 1 : 1 : 1 |
| shared | window | 101.1–103.9 | 97.3–99.9 | 2.43–2.53 | 2.1–2.2 | 0.04 | 2.00 | 3180 | 170–173 | 2 : 1 : 1 |
| shared | pair | 195.6–196.8 | 192.0–193.0 | 0.17–0.18 | 4.2–4.3 | 0.04 | 4.00 | 6363 | 174–198 | 1 : 1 : 1 |
| shared | parallel | 141.3–143.5 | 138.8–140.8 | 0.21–0.23 | 3.3–3.6 | 0.04 | 4.00 | 6363 | 176–199 | 1 : 2 : 2 |
| shared | chain | 186.6–193.3 | 179.3–185.6 | 4.29–4.51 | 3.9–4.2 | 0.03–0.04 | 4.00 | 6363 | 172–173 | 2 : 1 : 1 |
| hot | indexed | 379.7–392.7 | - | 51.61–52.14 | 333.7–346.0 | 0.01 | 22.30–22.32 | 23275–23298 | 218–259 | 50 : 50 : 1 |
| hot | serial | 100.8–105.5 | 98.9–103.4 | 0.19–0.20 | 2.2–2.4 | 0.05 | 2.00 | 1808 | 176 | 1 : 1 : 1 |
| hot | window | 100.9–104.7 | 96.8–100.5 | 2.49–2.51 | 2.2 | 0.04 | 2.00 | 1808 | 172 | 2 : 1 : 1 |
| hot | pair | 183.2–192.4 | 179.6–188.7 | 0.17–0.19 | 4.2 | 0.04 | 4.00 | 3619 | 174–179 | 1 : 1 : 1 |
| hot | parallel | 140.0–239.4 | 137.3–236.4 | 0.22–0.34 | 3.5–6.6 | 0.04–0.05 | 4.00 | 3619 | 183–198 | 1 : 2 : 2 |
| hot | chain | 185.6–192.7 | 178.3–185.1 | 4.31–4.34 | 4.0 | 0.03 | 4.00 | 3619 | 171–172 | 2 : 1 : 1 |
| sailing | joined | 254.9–264.2 | 250.2–259.1 | - | - | - | 6.00 | 398724 | 210–245 | 1 : - : - |

Fallback ACK/s (forward / reverse): history 432 / 426, separate 278 / 283, both 266 / 260, joined 203 / 209.

Across credits, measured direct trials with overlapping driver view updates:
window 8/8 (independent), 53 adjacent execution completion inversions in ACK order;
chain 8/8 (independent), 130 adjacent execution completion inversions in ACK order;
parallel 30/30 (all shapes), 0 adjacent execution completion inversions in ACK order;
shared and hot D2 0/32.

Across all cases, sampled process peak ranges (MiB): rss 167.2–335.0, heap 38.9–142.9, external 23.0–69.0, ab 20.1–66.1.
Max active Rabbit body bytes: 18135.
Host vmstat (5 s): mean idle 77.0%, minimum idle 7%, maximum I/O wait 72%, peak swap in/out 76166/254102 KiB/s.

Raw `m8.jsonl` SHA-256 `547b597247299170a75f6ccd335f04a5a7d0c74020febaa0ba74acb272ee5886`.

## Mongo 6.0.27

ACK/s, forward / reverse, rounded to integers. One definition before the divider; two after it.

```text
shape     P    indexed     serial     window  |       pair   parallel      chain
disjoint  1     98/108    477/472          –  |    251/263    368/371          –
disjoint  2    180/182    500/526    845/888  |    271/288    362/395    454/408
disjoint 10    346/366    501/522    869/898  |    281/272    381/386    489/480
disjoint 25    375/375    522/494    920/882  |    271/271    397/386    501/472
disjoint 50    403/425    492/496    881/919  |    268/283    379/392    471/494
shared    1    107/109    472/474          –  |    262/267    363/366          –
shared    2    177/178    505/492    518/496  |    243/265    388/376    281/278
shared   10    324/310    515/494    514/518  |    281/281    394/394    268/278
shared   25    306/313    496/518    496/496  |    277/271    369/374    265/273
shared   50    304/302    497/491    398/488  |    270/267    378/390    281/263
hot       1    113/109    492/488          –  |    277/272    378/384          –
hot       2    157/152    500/514    500/535  |    278/275    383/376    280/275
hot      10    153/153    509/497    514/503  |    275/273    382/399    279/273
hot      25    157/152    516/500    522/518  |    284/286    395/392    282/285
hot      50    158/157    545/522    512/524  |    270/283    373/400    274/284
```

Across 88 cells, median absolute round difference / pair mean was 2.6%, maximum 20.2%.
Median same-round rate ratios (minimum–maximum across credits and rounds):

| candidate / control | independent | shared | hot |
|---|---|---|---|
| serial / indexed | 1.44 (1.17–4.87) | 1.65 (1.59–4.39) | 3.32 (3.20–4.48) |
| window / indexed | 2.46 (2.16–4.87) | 1.62 (1.31–2.93) | 3.33 (3.19–3.51) |
| window / serial | 1.75 (1.69–1.85) | 1.00 (0.80–1.05) | 1.01 (0.94–1.04) |
| parallel / pair | 1.41 (1.33–1.47) | 1.40 (1.33–1.60) | 1.39 (1.37–1.46) |
| chain / pair | 1.75 (1.41–1.85) | 1.00 (0.95–1.16) | 1.00 (1.00–1.02) |

P50 stress endpoint, min–max of the two trials. Times are p99 ms; command and byte counts per measured ACK; RSS MiB.

| shape | variant | receive→ACK | queue | dispatch | execution | finish→ACK | pairs | bytes | RSS | slots : contexts : updates |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| disjoint | indexed | 125.0–134.8 | - | 53.18–57.65 | 77.6–85.8 | 0.00–0.01 | 22.00 | 25114 | 272 | 50 : 50 : 37–41 |
| disjoint | serial | 107.9–108.8 | 105.8–106.7 | 0.18 | 2.3 | 0.05 | 2.00 | 1836 | 173–175 | 1 : 1 : 1 |
| disjoint | window | 56.4–61.2 | 54.4–58.5 | 0.20–0.22 | 3.1 | 0.09–0.30 | 2.00 | 1836 | 174 | 2 : 2 : 2 |
| disjoint | pair | 192.3–202.2 | 188.4–198.4 | 0.16–0.17 | 4.2 | 0.04 | 4.00 | 3676 | 174–199 | 1 : 1 : 1 |
| disjoint | parallel | 142.6–148.2 | 139.8–145.2 | 0.20–0.23 | 3.4–3.5 | 0.04 | 4.00 | 3676 | 174–175 | 1 : 2 : 2 |
| disjoint | chain | 108.7–115.9 | 104.4–111.7 | 0.20–0.23 | 5.0–5.4 | 0.72–0.94 | 4.00 | 3676 | 173–183 | 2 : 2 : 2 |
| disjoint | history | 132.9–138.3 | 130.3–135.4 | - | - | - | 4.00 | 3687 | 175–176 | 1 : - : - |
| disjoint | separate | 207.8–211.0 | 203.7–207.1 | - | - | - | 6.00 | 4596 | 171–173 | 1 : - : - |
| disjoint | both | 213.8–221.3 | 209.3–217.2 | - | - | - | 7.00 | 5894 | 174–176 | 1 : - : - |
| shared | indexed | 244.0–255.0 | - | 49.26–50.38 | 205.4–245.2 | 0.01 | 22.00 | 27807 | 314–324 | 50 : 50 : 1 |
| shared | serial | 110.3–110.7 | 108.1–108.5 | 0.18–0.19 | 2.3–2.5 | 0.05 | 2.00 | 3180 | 173–174 | 1 : 1 : 1 |
| shared | window | 108.5–267.1 | 104.3–260.2 | 2.66–9.02 | 2.3–5.9 | 0.04–0.07 | 2.00 | 3180 | 170–174 | 2 : 1 : 1 |
| shared | pair | 203.7–208.3 | 199.6–204.2 | 0.17–0.18 | 4.3–4.4 | 0.04 | 4.00 | 6363 | 176–198 | 1 : 1 : 1 |
| shared | parallel | 139.6–152.7 | 136.8–149.9 | 0.24 | 3.3–3.4 | 0.04 | 4.00 | 6363 | 175–188 | 1 : 2 : 2 |
| shared | chain | 203.4–206.1 | 195.6–197.7 | 4.75 | 4.5 | 0.03 | 4.00 | 6363 | 171–177 | 2 : 1 : 1 |
| hot | indexed | 377.2–396.4 | - | 48.93–53.89 | 331.8–342.5 | 0.01 | 22.33–22.34 | 23306–23323 | 215–271 | 50 : 50 : 1 |
| hot | serial | 98.7–103.2 | 96.8–101.1 | 0.17–0.19 | 2.0–2.2 | 0.05 | 2.00 | 1808 | 176–177 | 1 : 1 : 1 |
| hot | window | 102.5–104.2 | 98.7–100.0 | 2.46–2.54 | 2.2–2.3 | 0.04 | 2.00 | 1808 | 170–173 | 2 : 1 : 1 |
| hot | pair | 193.7–201.9 | 189.9–197.9 | 0.17 | 4.3–4.4 | 0.04 | 4.00 | 3619 | 173–175 | 1 : 1 : 1 |
| hot | parallel | 138.3–148.6 | 135.7–145.5 | 0.22–0.23 | 3.2–3.3 | 0.04 | 4.00 | 3619 | 176–186 | 1 : 2 : 2 |
| hot | chain | 194.5–197.3 | 186.9–189.7 | 4.40–4.56 | 4.1–4.2 | 0.03 | 4.00 | 3619 | 175–195 | 2 : 1 : 1 |
| sailing | joined | 252.5–260.1 | 247.8–254.8 | - | - | - | 6.00 | 398724 | 236–254 | 1 : - : - |

Fallback ACK/s (forward / reverse): history 399 / 427, separate 259 / 255, both 246 / 251, joined 205 / 210.

Across credits, measured direct trials with overlapping driver view updates:
window 8/8 (independent), 88 adjacent execution completion inversions in ACK order;
chain 8/8 (independent), 97 adjacent execution completion inversions in ACK order;
parallel 30/30 (all shapes), 0 adjacent execution completion inversions in ACK order;
shared and hot D2 0/32.

Across all cases, sampled process peak ranges (MiB): rss 169.5–326.0, heap 44.1–134.7, external 22.9–78.6, ab 20.0–64.7.
Max active Rabbit body bytes: 18135.
Host vmstat (5 s): mean idle 83.3%, minimum idle 48%, maximum I/O wait 29%, peak swap in/out 146922/40309 KiB/s.

Raw `m6.jsonl` SHA-256 `285b92161d76ef2a452fe0b25690a75618305b604e8ce085b7b30a43e0a9f2ac`.
