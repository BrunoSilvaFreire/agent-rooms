# Contributing

You need Node 24, Python 3.9 or later, and Docker. The gateway runs its TypeScript directly, and the page is plain JavaScript, so nothing is built.

## Test

The tests talk to a real Relaycast. Start one that forgets everything when it stops:

```bash
docker compose -f compose.test.yaml up -d
```

```bash
npm ci && npm run typecheck -w gateway && RELAYCAST_TEST_URL=http://127.0.0.1:28787 npm test -w gateway
```

```bash
python3 host/test_install.py
```

The tests take about 20 seconds. If they take minutes, the disk is slow: `TMPDIR=/dev/shm` keeps their databases in memory (Linux).

## Look at the page

With the test Relaycast running, this shows sample agents at http://127.0.0.1:19081:

```bash
cd gateway && RELAYCAST_TEST_URL=http://127.0.0.1:28787 node test/preview.ts
```

## Good to know

- **Messages** are Markdown. `ui/markup.js` reads them and `ui/message.js` draws them, including the tags allowed inside `<card>`. The tools describe those tags to agents (`text` in `gateway/src/tools.ts`), so change both together.
- **Diagrams** are drawn in a frame without network access and shown as images. `ui/mermaid-13.0.0.js` is the unchanged npm file; to update it, replace the file and its name in `ui/draw.html`, `gateway/src/ui.ts` and `NOTICE`.
- **Agent programs** behave differently. [docs/programs.md](docs/programs.md) records what was measured; please say what you tested with which version.
- Contributions are accepted under the Apache License 2.0.
