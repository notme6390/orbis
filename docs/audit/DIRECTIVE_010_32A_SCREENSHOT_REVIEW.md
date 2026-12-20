# Directive 010.32A — Screenshot Review Fixes
- ORB-074: BarChart bar half-width 140→92 (diverging 66→56), clear gap before end labels.
- ORB-075/076/080: month input 11.25rem + padding (Money+One), Stat amount nowrap clamp.
- ORB-077/078: POS tax label own nowrap line; pinned footer preserved (ORB-038 accepted).
- ORB-081: One workspace/role row wraps to second row, no overflow-x scroll; all controls reachable.
- ORB-082: mobile titles already concise view labels; accessible names preserved.
- ORB-083 axe incomplete (not violations): label-content-name-mismatch 29 = manual verification (icon+label nav, visible text subset of aria-label by design); color-contrast 20 = tool limitation (gradient/image backgrounds axe cannot compute; serious contrast defects were fixed 010.31, 0 violations); aria-prohibited-attr 13 = manual verification (aria-label on div regions). No WCAG claim.
- ORB-084: verification dedupes filenames (-again), register distinguishes entries; clipped-control bounding-rect check added, fails on controls outside viewport.
Recapture via branch verification workflow after upload.
