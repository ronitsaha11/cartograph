# Cartograph browser explorer (experimental)

Shows one repository's architecture in a browser tab. The analysis runs on your
machine, and nothing is sent anywhere.

## Use

```
cartograph-serve path/to/repository
```

Open the link it prints, or add `--open`. The link works once; press Enter in
the terminal for another. Press Ctrl+C to stop. Nothing is installed and nothing
is written to disk. To remove it, delete the program.

`cartograph-serve --help` lists the options.

## What it needs

- A current browser with WebGL 2.
- Nothing else to install: no Rust, Node.js or Visual C++ runtime, no internet
  connection, and no copy of Cartograph's source.

It analyses TypeScript, TSX and Python.

## Limits

- Experimental: its design (ADR-0024) is proposed, not accepted.
- Tested only on the platforms the release that holds this file names.
- The program is not signed. Windows SmartScreen, Smart App Control or macOS
  Gatekeeper may warn about it or stop it.
- It answers on `127.0.0.1` only. Another program on the same machine can still
  keep it busy so that it does not answer.
- On a machine you share, do not use `--open`: until the page has used the link,
  a moment later, other users may be able to read it from the list of running
  programs.
- Memory and time grow with the repository. There is no limit on the size of a
  source file yet.
