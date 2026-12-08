# Runtime guide

## Create a standalone host

From a checkout with dependencies installed, run:

```sh
npm exec -- terse-agents init ../my-actors
cd ../my-actors
npm install
npm run dev
```

The new project includes the echo agent and a versioned runtime tarball in `vendor/`. Commit the tarball and lockfile with the host so local and remote builds use the same runtime.

## Call it from a backend

`thread(id)` connects to the same actor as the CLI. Creation is repeatable for the same thread, agent and owner. Sending returns a queue receipt. Read the thread to observe execution and find the resulting messages.

```js
import { thread } from '@standardagents/terse-durable-actors-runtime'

const conversation = thread('support-42')
await conversation.create({ agent: 'standardagent-example/echo', ownerId: 'user-42' })
const { messageId } = await conversation.send({ role: 'user', content: 'Hello' })
console.log('Queued', messageId)

// In a later request, or while polling until the turn finishes:
const { status, messages } = await conversation.read()
console.log(status.state, messages.filter(m => m.role === 'assistant' && !m.silent))
```

The client defaults to the local Terse server on port 7100. For a different port, run `npm run dev -- --port 17130` and set `TERSE_ACTOR_URL=http://127.0.0.1:17130/v1/projects/local/actors` in the calling process. To connect to a hosted project, set that process’s `TERSE_ACTOR_URL` and `TERSE_API_KEY`. Your backend authenticates the end user and controls which thread IDs they can access.

## Deploy on Terse Cloud

1. Sign in with `npx terse auth login` from the host project.
2. Obtain the `terse.config.json` for the hosted project you intend to deploy to. For a new project, run the [Terse CLI](https://docs.useterse.ai/reference/cli) command `terse init <new-project-name>` in an empty parent directory, then copy the generated `terse.config.json` into your host project. Verify the project ID before deploying.
3. In the host, set any required project secrets with `npx terse secrets add THREAD_INSTANCE_ENV`. For encrypted checkpoints, also set `THREAD_STORAGE_KEY` to a stable base64-encoded 32-byte key. Secret thread environment overrides require encryption. Preserve the key across deployments to keep existing checkpoints readable.
4. Run `npm run deploy`. Set the actor URL printed by Terse and a project-authorized API key on your calling backend.

## SQLite migrations

Each time Terse constructs a `StandardThread`, the constructor runs pending Drizzle migrations before it accepts requests or alarms. The first migration adopts existing checkpoint rows, including encrypted ones. To change the schema, edit `src/schema.ts`, run `npm run db:generate`, and commit the generated files under `drizzle/`.

## HTTP endpoints

The optional Node gateway exposes agent-defined routes at `/threads/{id}/{path}`. Import `createGateway` from `@standardagents/terse-durable-actors-runtime/gateway` and pass a map of caller IDs to bearer tokens. From a repository checkout you can also run `npm run gateway` with that map in `THREAD_BEARERS` and the listening address in `HOST` and `PORT`. Use HTTPS for external traffic. The example exposes `GET /threads/first-thread/count` to the thread owner (the CLI uses `cli-user` by default).

## Conformance

From a checkout, run `npm test` and `npm run typecheck`. With the local server running, `npm run example` checks two successive turns on a fresh thread.

The implementation targets the [Standard Agent Specification 0.2.0 core runtime](https://standardagentspec.org/0.2.0/infrastructure/runtime) and [packed package format](https://standardagentspec.org/0.2.0/distribution/packaging). The conformance adapter declares the core profile only. To run the official installed suite, with access to the separate suite, build the matching [conformance repository](https://github.com/standardagents/conformance) in a sibling directory named `conformance`, then run `npm run conformance -- --pm npm`. The runner also accepts `pnpm` or `yarn` and writes JSON reports under `conformance/results/`.

For v0.1.0, the installed npm run passed all 2,382 core checks (2,133 MUST and 249 SHOULD) against suite commit `44972d0`. The harness separately recorded a 60-second intermediate wait in `subagents.injection.hidden` on profile `p1`: it waits for a third request before sending the follow-up that produces that request. All assertions for that scenario passed.
