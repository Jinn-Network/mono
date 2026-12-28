# Colophon report

**Partial comparison. No comparative winner is stated.**

Scope: 3 tasks · 2 arms · 1 replicates · self-run.

Report SHA-256: `2990c3315ea11fa67c7f19712a0d46af6c6e950d97a848668e5f0c3c46b38a53`

Matrix SHA-256: `90f0eba09d9e83cc594df625f557cbcc8aeb31d5863a9a0a6aa872bcfd8f7c62`

Read the [full report](index.html), [limitations](index.html#limitations), and [portable verification instructions](index.html#verification).

## What happened, task by task

No paired descriptive measurement is available. No comparative winner is stated.

This bundled sample demonstrates the evidence path, not agent quality. Its outcomes are synthetic and derived from the sample consensus inputs.

- **Will the alpha proposal pass its scheduled vote?** — Sample consensus input: 64% Yes. Synthetic sample resolution: Yes.
  - **baseline**, replicate 1: No solve output is present for this accounted cell.; No primary score; outcome expired. Task evidence `records/cf562b509aea2faa5fa9cef1d598e771efd516e4d1af6ff15064c37deb69f0e2.bin`; outputs none; verdicts none.
  - **sample**, replicate 1: No solve output is present for this accounted cell.; No primary score; outcome expired. Task evidence `records/cf562b509aea2faa5fa9cef1d598e771efd516e4d1af6ff15064c37deb69f0e2.bin`; outputs none; verdicts none.
- **Will the bravo shipment arrive before its deadline?** — Sample consensus input: 32% Yes. Synthetic sample resolution: No.
  - **baseline**, replicate 1: No solve output is present for this accounted cell.; No primary score; outcome expired. Task evidence `records/e0f3b6357225d196d80f57757a15ec72609edb1c946d8dd2a288408acd35ccef.bin`; outputs none; verdicts none.
  - **sample**, replicate 1: Forecast 50% Yes; No primary score; outcome judged. Task evidence `records/e0f3b6357225d196d80f57757a15ec72609edb1c946d8dd2a288408acd35ccef.bin`; outputs `records/6767f9fbcf5cf0d7ed13c40af4ff08d1b3e22e604062f6d5035bf61b782f9085.bin`; verdicts `records/1f1a908d63bf9335ebb1e34d97892c8bbf616c35ce8646678fbc07d8d8bf7ebb.bin`.
- **Will the charlie contract renew for another term?** — Sample consensus input: 100% Yes. Synthetic sample resolution: Yes.
  - **baseline**, replicate 1: Forecast 90% Yes; No primary score; outcome judged. Task evidence `records/02628936cb7504b866ce26288eb7d18366c8cf6a1cd348c96d4f494c2920be9c.bin`; outputs `records/4f9ddca2ab39be19cca895f803a5671f1d1419ab611c17c57336449425f7a4d6.bin`; verdicts `records/ff175e5172e52e7de80f8e9330d51aaf2c96ab98b122cf44f52df5f6d3f3a210.bin`.
  - **sample**, replicate 1: prediction — 18 authenticated bytes; No primary score; outcome unscorable. Task evidence `records/02628936cb7504b866ce26288eb7d18366c8cf6a1cd348c96d4f494c2920be9c.bin`; outputs `records/07bcd0a1f0c78fb8e4cbbe0792040d8e3f0bf05c0ed4bc5758b1b210834de7d8.bin`; verdicts none.

## Prominent adverse facts

- Matrix: Partial comparison; incomplete cells remain accounted below.
- No rate is stated for arm sample: none of its cells reached a pass or fail verdict.
- Report conflicted cells: 1.
- Claim conflicted cells: 1.
- Report limitations: 6; read every limitation below.
- Claim limitations: 6; read every limitation below.

## Configurations

- **baseline** — pinning: {"harness":{"id":"prediction-v1-baseline","version":"1.0.0"}}
- **sample** — pinning: {"harness":{"id":"sample-uniform","version":"0.1.0"}}

## Sealed Matrix accounting

Source: authenticated [`matrix.json`](matrix.json). These stored values are not reconciled with another source.

    {"attrition":{"asymmetryFlags":[],"perArm":{"baseline":{"excluded":0,"expected":3,"expired":2,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":0},"sample":{"excluded":0,"expected":3,"expired":1,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":1}}},"completeness":{"expected":6,"floor":"1","judged":2,"runOutcome":"partial"}}

## Sealed Report facts

Source: authenticated [`report.json`](report.json). These stored values are not reconciled with another source.

### Sealed Report arm results

| Arm | Judged n | All planned slots | Not in the denominator | Pass rate | Wilson low | Wilson high |
|---|---:|---:|---:|---:|---:|---:|
| baseline | 1 | 3 | 2 | 1.0000 | 0.2065 | 1.0000 |
| sample | 0 | 3 | 3 | No rate is stated | Not stated | Not stated |

### Report method and preregistration

- Report method: method/wilson @ 1
- Report preregistered: yes
- Report parameters: {"verdictRule":"sole"}

### Report conflicts

    {"cellKeys":["e0f3b6357225d196d80f57757a15ec72609edb1c946d8dd2a288408acd35ccef/sample/1"],"count":1}

### Report disclosures

    {"perSubject":[{"attrition":{"asymmetryFlags":[],"perArm":{"baseline":{"excluded":0,"expected":3,"expired":2,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":0},"sample":{"excluded":0,"expected":3,"expired":1,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":1}}},"completeness":{"expected":6,"floor":"1","judged":2,"runOutcome":"partial"},"independence":0,"integrityTiers":{"attested-only":0,"re-derivable":6},"pinning":{"harness":{"match":0,"mismatch":0,"unverifiable":6},"isolation":{"match":5,"mismatch":0,"unverifiable":1},"loadout":{"match":0,"mismatch":0,"unverifiable":6},"model":{"match":0,"mismatch":0,"unverifiable":6}},"subjectSha256":"90f0eba09d9e83cc594df625f557cbcc8aeb31d5863a9a0a6aa872bcfd8f7c62"}]}

### Report limitations

- This is a local, self-run venue: the same operator controls task dispatch, execution, and evaluation.
- Pre-registration here is a discipline enforced by this tool, not a proof against the run's own owner — nothing prevents the owner from having altered the record before publishing it.
- Run pinning on the harness, model, and loadout axes is unverifiable: this run's results were imported from an external harness dump, so no venue dispatched these cells and no admission gate saw the attempt.
- Cost figures, where present, are self-reported by this venue and were never independently settled.
- Distinct solver and evaluator identities prove agent-distinctness only — each evaluator identity is backed by its own workspace-minted signing key, whose verdict signature this product verifies — not that they are independent real-world parties.
- This venue's publication source is owner-controlled and has no witness: the owner holds its signing key and hosts its archive, so it can rewrite what it published before a reader first fetches it, and only a reader who kept an earlier copy can detect a later rewrite.

## Stored Claim facts

Source: authenticated [`claim-package.json`](claim-package.json). These stored values are not reconciled with another source.

### Stored claim mirror

| Arm | Judged n | All planned slots | Not in the denominator | Pass rate | Wilson low | Wilson high |
|---|---:|---:|---:|---:|---:|---:|
| baseline | 1 | 3 | 2 | 1.0000 | 0.2065 | 1.0000 |
| sample | 0 | 3 | 3 | No rate is stated | Not stated | Not stated |

### Claim method and preregistration

- Claim method: method/wilson @ 1
- Claim preregistered: yes
- Claim parameters: {"verdictRule":"sole"}

### Claim completeness

    {"expected":6,"floor":"1","judged":2,"runOutcome":"partial"}

### Claim attrition

    {"asymmetryFlags":[],"perArm":{"baseline":{"excluded":0,"expected":3,"expired":2,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":0},"sample":{"excluded":0,"expected":3,"expired":1,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":1}}}

### Claim conflicts

    {"cellKeys":["e0f3b6357225d196d80f57757a15ec72609edb1c946d8dd2a288408acd35ccef/sample/1"],"count":1}

### Claim disclosures

    {"integrityTierCounts":{"attested-only":0,"re-derivable":6},"perSubject":[{"attrition":{"asymmetryFlags":[],"perArm":{"baseline":{"excluded":0,"expected":3,"expired":2,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":0},"sample":{"excluded":0,"expected":3,"expired":1,"invalidated":0,"judged":1,"replacements":0,"unjudged":0,"unscorable":1}}},"completeness":{"expected":6,"floor":"1","judged":2,"runOutcome":"partial"},"independence":0,"integrityTiers":{"attested-only":0,"re-derivable":6},"pinning":{"harness":{"match":0,"mismatch":0,"unverifiable":6},"isolation":{"match":5,"mismatch":0,"unverifiable":1},"loadout":{"match":0,"mismatch":0,"unverifiable":6},"model":{"match":0,"mismatch":0,"unverifiable":6}},"subjectSha256":"90f0eba09d9e83cc594df625f557cbcc8aeb31d5863a9a0a6aa872bcfd8f7c62"}],"pinningUnverifiableCounts":{"harness":6,"isolation":1,"loadout":6,"model":6}}

### Claim limitations

- This is a local, self-run venue: the same operator controls task dispatch, execution, and evaluation.
- Pre-registration here is a discipline enforced by this tool, not a proof against the run's own owner — nothing prevents the owner from having altered the record before publishing it.
- Run pinning on the harness, model, and loadout axes is unverifiable: this run's results were imported from an external harness dump, so no venue dispatched these cells and no admission gate saw the attempt.
- Cost figures, where present, are self-reported by this venue and were never independently settled.
- Distinct solver and evaluator identities prove agent-distinctness only — each evaluator identity is backed by its own workspace-minted signing key, whose verdict signature this product verifies — not that they are independent real-world parties.
- This venue's publication source is owner-controlled and has no witness: the owner holds its signing key and hosts its archive, so it can rewrite what it published before a reader first fetches it, and only a reader who kept an earlier copy can detect a later rewrite.

### Claim assurance, rehearsal, and self-run trust boundary

- Assurance: direct-check — {"distinctEvaluator":false,"independence":"disclosed","minVerdicts":1,"verdictRule":"sole"}
- Boundary: Distinct evaluator identities are workspace-minted keys; they prove agent-distinctness, not party-independence, on this self-run venue.
- Rehearsal: null
- Venue honesty: {"limits":\["This is a local, self-run venue: the same operator controls task dispatch, execution, and evaluation.","Pre-registration here is a discipline enforced by this tool, not a proof against the run's own owner — nothing prevents the owner from having altered the record before publishing it.","Run pinning on the harness, model, and loadout axes is unverifiable: this run's results were imported from an external harness dump, so no venue dispatched these cells and no admission gate saw the attempt.","Cost figures, where present, are self-reported by this venue and were never independently settled.","Distinct solver and evaluator identities prove agent-distinctness only — each evaluator identity is backed by its own workspace-minted signing key, whose verdict signature this product verifies — not that they are independent real-world parties.","This venue's publication source is owner-controlled and has no witness: the owner holds its signing key and hosts its archive, so it can rewrite what it published before a reader first fetches it, and only a reader who kept an earlier copy can detect a later rewrite."\],"preRegistration":"structural-and-append-order-only","unverifiableAxisCounts":{"harness":6,"isolation":1,"loadout":6,"model":6},"venue":"self-run"}

## Verification assembly dissent

Source: authenticated [verification assembly](verification/assembly.jsonl).

    {"dissentCellKeys":[]}

## Raw records and catalogs

### Top-level records and catalogs

- [Benchmark record (`benchmark.json`)](benchmark.json)
- [Run record (`run.json`)](run.json)
- [Matrix record (`matrix.json`)](matrix.json)
- [Report payload (`report.json`)](report.json)
- [Report signature envelope (`report-envelope.json`)](report-envelope.json)
- [Claim package (`claim-package.json`)](claim-package.json)
- [Static-bundle projection (`static-bundle.json`)](static-bundle.json)
- [Evidence catalog (`evidence.json`)](evidence.json)
- [Verdict catalog (`verdicts.json`)](verdicts.json)
- [Verification assembly (`verification/assembly.jsonl`)](verification/assembly.jsonl)
- [Public trust material (`trust/public-keys.json`)](trust/public-keys.json)

### Every manifest-listed content-addressed record

- [CAS record `records/02628936cb7504b866ce26288eb7d18366c8cf6a1cd348c96d4f494c2920be9c.bin`](records/02628936cb7504b866ce26288eb7d18366c8cf6a1cd348c96d4f494c2920be9c.bin)
- [CAS record `records/07bcd0a1f0c78fb8e4cbbe0792040d8e3f0bf05c0ed4bc5758b1b210834de7d8.bin`](records/07bcd0a1f0c78fb8e4cbbe0792040d8e3f0bf05c0ed4bc5758b1b210834de7d8.bin)
- [CAS record `records/184704c1412698a272703cfff24e197ceb56d3dd6761ec461a139cd1700892a4.bin`](records/184704c1412698a272703cfff24e197ceb56d3dd6761ec461a139cd1700892a4.bin)
- [CAS record `records/1f1a908d63bf9335ebb1e34d97892c8bbf616c35ce8646678fbc07d8d8bf7ebb.bin`](records/1f1a908d63bf9335ebb1e34d97892c8bbf616c35ce8646678fbc07d8d8bf7ebb.bin)
- [CAS record `records/2070cc36a954605ea2466e5535ec373ad87a00e89286a9e7cf3c5fdccf88b0cf.bin`](records/2070cc36a954605ea2466e5535ec373ad87a00e89286a9e7cf3c5fdccf88b0cf.bin)
- [CAS record `records/20f6d38216c74f7af1146b3aadb332168ce5bcb2d91f5ec83ecc1b7fa4269237.bin`](records/20f6d38216c74f7af1146b3aadb332168ce5bcb2d91f5ec83ecc1b7fa4269237.bin)
- [CAS record `records/3598b237510b29b68a0c4711212685e5ac9989d2ddf9eab9d64e2effb67f0a84.bin`](records/3598b237510b29b68a0c4711212685e5ac9989d2ddf9eab9d64e2effb67f0a84.bin)
- [CAS record `records/4f9ddca2ab39be19cca895f803a5671f1d1419ab611c17c57336449425f7a4d6.bin`](records/4f9ddca2ab39be19cca895f803a5671f1d1419ab611c17c57336449425f7a4d6.bin)
- [CAS record `records/5c35dd5334ead10a3a4556c5c225de72a53f3ab4805773babcf901ecf8d5f34e.bin`](records/5c35dd5334ead10a3a4556c5c225de72a53f3ab4805773babcf901ecf8d5f34e.bin)
- [CAS record `records/6652ade83ba05542675324cedb23b2f8d2c64fd858c0775d60e41bf8d424fba3.bin`](records/6652ade83ba05542675324cedb23b2f8d2c64fd858c0775d60e41bf8d424fba3.bin)
- [CAS record `records/6767f9fbcf5cf0d7ed13c40af4ff08d1b3e22e604062f6d5035bf61b782f9085.bin`](records/6767f9fbcf5cf0d7ed13c40af4ff08d1b3e22e604062f6d5035bf61b782f9085.bin)
- [CAS record `records/70fb276a4de18bdec0852f26956b8582aa05befcff18b8ea7029627e9062f714.bin`](records/70fb276a4de18bdec0852f26956b8582aa05befcff18b8ea7029627e9062f714.bin)
- [CAS record `records/7d964d95254ba67d18d75db7aeacf70b1c4f6dae51d30edab3ad4d0806002ab6.bin`](records/7d964d95254ba67d18d75db7aeacf70b1c4f6dae51d30edab3ad4d0806002ab6.bin)
- [CAS record `records/9a30b8d58edf221246c00c36d65b631bc924afcf7778d958b6903a7bf048cf8e.bin`](records/9a30b8d58edf221246c00c36d65b631bc924afcf7778d958b6903a7bf048cf8e.bin)
- [CAS record `records/a4ba0b7b72e2c73045fe5e50533be670165f8f3da083211a7d6b5a1487845301.bin`](records/a4ba0b7b72e2c73045fe5e50533be670165f8f3da083211a7d6b5a1487845301.bin)
- [CAS record `records/a6821a066168cb199adf550ec515ad14dc7f9a27587963cbb5cc549732a31e0c.bin`](records/a6821a066168cb199adf550ec515ad14dc7f9a27587963cbb5cc549732a31e0c.bin)
- [CAS record `records/a8aefa456f5e1758eefcbe7c1e1571edddbfea453fb9132c57398288533ee269.bin`](records/a8aefa456f5e1758eefcbe7c1e1571edddbfea453fb9132c57398288533ee269.bin)
- [CAS record `records/aa6983faeffb6e320babadb991808e9202e164c0a98c93ae7b9bace2605eb97e.bin`](records/aa6983faeffb6e320babadb991808e9202e164c0a98c93ae7b9bace2605eb97e.bin)
- [CAS record `records/acdf1b77336c7f8fc12ac86a5a29f19da5bc4d3d22f55acb8fcfe3a217c01f25.bin`](records/acdf1b77336c7f8fc12ac86a5a29f19da5bc4d3d22f55acb8fcfe3a217c01f25.bin)
- [CAS record `records/afde52e2fbae6ea4bea02e96a2170c3de7dbd1b621612fdffcc35c85c66db63f.bin`](records/afde52e2fbae6ea4bea02e96a2170c3de7dbd1b621612fdffcc35c85c66db63f.bin)
- [CAS record `records/b456676d90ecf6b9a398529a61e3ad4855633b0a7881de6797b4549885ae81c1.bin`](records/b456676d90ecf6b9a398529a61e3ad4855633b0a7881de6797b4549885ae81c1.bin)
- [CAS record `records/b4fa13ad8be7fc15695965d93e3a95c3feb4c18ab47cff26b0931423a677457f.bin`](records/b4fa13ad8be7fc15695965d93e3a95c3feb4c18ab47cff26b0931423a677457f.bin)
- [CAS record `records/b613bbd1edfd9a9985b50f685eb08e0c0918cef1b8c25993365d9aad4f62de82.bin`](records/b613bbd1edfd9a9985b50f685eb08e0c0918cef1b8c25993365d9aad4f62de82.bin)
- [CAS record `records/cf562b509aea2faa5fa9cef1d598e771efd516e4d1af6ff15064c37deb69f0e2.bin`](records/cf562b509aea2faa5fa9cef1d598e771efd516e4d1af6ff15064c37deb69f0e2.bin)
- [CAS record `records/e0f3b6357225d196d80f57757a15ec72609edb1c946d8dd2a288408acd35ccef.bin`](records/e0f3b6357225d196d80f57757a15ec72609edb1c946d8dd2a288408acd35ccef.bin)
- [CAS record `records/ff175e5172e52e7de80f8e9330d51aaf2c96ab98b122cf44f52df5f6d3f3a210.bin`](records/ff175e5172e52e7de80f8e9330d51aaf2c96ab98b122cf44f52df5f6d3f3a210.bin)

## Portable verification

Copy the complete bundle directory. Reproduce publication with the exact verifier:

    npx @colophon-claims/check@0.2.1 <bundle-dir>

Use the compatible major line to receive fixes that preserve this bundle-format contract:

    npx @colophon-claims/check@0.2 <bundle-dir>

The verifier authenticates the manifest, records, evidence graph, Matrix, Report, claim consistency, and every presentation byte using only bundle-carried public trust material. See [index.html#verification](index.html#verification). Built on Jinn.

Typography is embedded for offline use from the SIL Open Font License distributions of Newsreader, Public Sans, and IBM Plex Mono. The complete notices follow so the redistributed font software travels with its license.

## Newsreader font license

```text
Copyright 2020 The Newsreader Project Authors (http://github.com/productiontype/Newsreader) Newsreader-Italic[opsz,wght].ttf: Copyright 2020 The Newsreader Project Authors (http://github.com/productiontype/Newsreader)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## Public Sans font license

```text
Copyright 2015 The Public Sans Project Authors (https://github.com/uswds/public-sans) PublicSans-Italic[wght].ttf: Copyright 2015 The Public Sans Project Authors (https://github.com/uswds/public-sans)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## IBM Plex Mono font license

```text
Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-ThinItalic.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-ExtraLight.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-ExtraLightItalic.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-Light.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-LightItalic.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-Regular.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-Italic.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-Medium.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-MediumItalic.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-SemiBold.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-SemiBoldItalic.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-Bold.ttf: Copyright 2017 IBM Corp. All rights reserved. IBMPlexMono-BoldItalic.ttf: Copyright 2017 IBM Corp. All rights reserved.

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
