# Where code lives

Every file in `src/` has one home, chosen by what the file is. When a file does two things, it is two files.

## The homes

| folder | what belongs |
|---|---|
| `src/routes/` | Fastify routes of the control API. A route parses the request, calls one controller, and turns its answer into a reply. It holds no business logic and imports neither `services/` nor `clients/`, the logger aside. The registrar is `routes/routes.ts`, never `index.ts` |
| `src/plugins/` | where a request enters: Fastify hooks and the guards a route attaches, such as the control API's token check |
| `src/controllers/` | a folder per domain, a file per topic, **one use case per exported function** (start a recording, read a guild's settings). A controller decides and returns typed data. It knows nothing of Fastify and imports no other controller |
| `src/services/` | a folder per domain: what several use cases share, a recording's running session, voice capture, captions, consent, and anything that holds state between calls |
| `src/clients/` | I/O wrappers: Discord's REST API and gateway, Deepgram, core-server, ffmpeg, object storage, files on disk, the logger |
| `src/views/` | the pages the control API serves, as strings. A view imports only `types/`, `config/` and `utils/` |
| `src/utils/` | pure functions: no file system, network, logger, Fastify reply or module state. Name the file for what it does (`vtt-generator.ts`), never `helpers.ts` |
| `src/types/` | every type another file imports, by domain. A file's own types stay with it |
| `src/config/` | the environment mapping and fixed data, and the only place `process.env` is read. A value the code reads at call time is a function here, so a test can set the environment first |

The process entry files sit directly in `src/`:
- `index.ts` is the image's entry (`node dist/index.js`);
- `cli.ts` is the `disrecord` command;
- `standalone.ts` boots serve mode;
- `app.ts` builds the control server.

## A route and its controller

The route keeps what is HTTP: the guard that checks the caller, the body's parse, the reply. The controller keeps the
rest: what the use case decides, and every call to a service or a client. A refusal is a value, not an exception: the
controller returns an outcome (`{ kind: 'session-not-found' }`) and the route maps each kind to a status and a body, so the
route reads as the endpoint's contract. A controller throws only for what nobody planned.

## Imports point down

```
types  <  config, utils, views  <  clients  <  services  <  controllers  <  plugins  <  routes  <  index.ts, cli.ts, standalone.ts, app.ts
```

A file imports its own layer and the layers below it. A type-only import counts: it is still a dependency on the layer
it names. Code two layers share belongs in the lower one.

## One file, one size

A file over 400 lines becomes a folder: `foo.ts` becomes `foo/foo.ts`, with its parts beside it (`foo/start.ts`,
`foo/billing.ts`). There is no `index.ts` and no barrel: import a part by its own name. 800 lines is the hard cap.

## Tests

Each kind of test has one home, and reaches only as far as its home allows.

- **A unit test** proves one file. It sits beside it: `foo.ts` is tested by `foo.test.ts`, and by `foo.<aspect>.test.ts`
  when it has more than one. A folder file's tests sit in its folder. It imports what `foo.ts` may import, its own layer
  and the layers below, and the helpers in `tests/helpers/`, and mocks the rest.
- **An integration test** proves several files together, through the highest of them. It sits beside that file, named
  `foo.integration.test.ts` (or `foo.<aspect>.integration.test.ts`): a test that drives the control server through
  `startControlServer` is `app.<aspect>.integration.test.ts`, and the CLI against a real control server on a socket is
  `cli.control-server.integration.test.ts`.
- **An end-to-end test** drives the running container as its user does, and sits in `tests/e2e/`. A journey through
  core is tested on dev-tools' e2e stack.
- **A whole-repo check** sits in `tests/repo/`: the layout test, the checker's own test, and the scan that keeps every
  Discord REST call inside `DiscordRest`.
- **A fixture** sits beside the file it stands for, as `foo.fixture.json` (or `foo.<aspect>.fixture.json`).
- `tests/helpers/` holds the helpers tests share, imported as `@tests/helpers/<name>.js`.

`npm test` runs every test, integration tests included: they need nothing outside the process. `npm run test:integration`
runs only those, and `npm run test:unit` the rest. The build leaves every test out of `dist/`.

Mock a module by its `@/` path. A mock is matched by path, not checked by `tsc`: when a symbol leaves a file that still
exists, a mock of the old path stops catching it and the real code runs. Move a symbol and its mocks together, and leave
no re-export behind.

## How it is enforced

- `scripts/check-layer-order.mjs` (`npm run check:layers`, in pre-commit and CI) reads every file in `src/` and fails on:
  - an import that points up a layer, a test's included (a test directly in `src/` is in the layer of the file it is
    named for);
  - a route that imports `services/`, or a client other than the logger;
  - a controller that imports another controller or Fastify;
  - a util that does I/O, reads the environment, imports above `utils/` or holds module state;
  - `process.env` outside `config/`;
  - an `index.ts` other than `src/index.ts`;
  - a file over 400 lines, and any over 800.

  It also fails on a top-level entry of `src/` that its layer list does not name, and on an import it cannot resolve.
- `tests/repo/layout.test.ts` (`npm test`): tests beside their source, and every `jest.mock` path naming a file.
- `tests/repo/scripts/check-layer-order.test.ts` shows the checker failing on each break.
- Every rule holds at zero: there is no list of exceptions.

## Moving a file

Move it with its tests and its mocks in one commit, and change nothing else in that commit, so `git diff -M` shows a
rename and import lines. Import with the `.js` suffix the build emits (`@/services/recording/foo.js`); `tsc-alias`
rewrites each alias in `dist/`, and the build fails on one it missed (`scripts/check-dist-aliases.mjs`).
