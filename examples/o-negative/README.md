# Blood / O-negative Example

End-to-end Spana tests for native **Blood / O-negative** apps using the built-in JSON-lines TCP protocol v1 (`ONEG_TEST="<port> <token>"`), isolated `ONEG_DIR` state, shared headless `Xvfb` on Linux, native `reach` scrolling, and frame-phase profiling (`pictures` / `EyeSeen`).

## Run on Linux (headless Xvfb)

```bash
ONEG_GALLERY_BIN=/path/to/o-negative-2/dist/linux/gallery/gallery \
  spana test gallery.flow.ts --platform linux --workers 4 --filmstrip
```

Run `notes.flow.ts` by pointing `ONEG_GALLERY_BIN` at the `notes` binary (or updating `apps.linux.binaryPath`):

```bash
ONEG_GALLERY_BIN=/path/to/o-negative-2/dist/linux/notes/notes \
  spana test notes.flow.ts --platform linux
```

## Run on macOS

```bash
ONEG_MACOS_APP=/path/to/Gallery.app \
  spana test gallery.flow.ts --platform macos
```

## What's exercised

- Zero-overhead native `tree`, `tap`, `type`, `key`, `dark`, `reach`, `shot`, `reset`, and `pictures` calls over persistent TCP.
- Automatic ref-counted headless `Xvfb` display sharing across parallel workers on Linux.
- Isolated `ONEG_DIR` state directory per worker and protocol `reset` between reused flows.
- Every-step `--filmstrip` capture with Rust HUD annotation (`filmstrip.html`).
