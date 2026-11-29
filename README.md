# PNG Squeeze

A dependency-free PNG optimizer for the make.fun screenshot-compression benchmark. It evaluates lossless color layouts, PNG filters, and DEFLATE strategies, then writes the smallest valid candidate.

## Run

Requires Node.js 22.18 or later. The program reads `<MAKEFUN_INPUT_DIR>/<id>/image.png` and writes `<MAKEFUN_OUTPUT_DIR>/<id>/image.png`; both directories default to `/input` and `/output`.

```sh
node main.ts
```
