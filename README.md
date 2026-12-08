# Standard Agents on Terse Durable Actors

Run a packed [Standard Agent](https://standardagentspec.org/) as a [Terse Durable Actor](https://docs.useterse.ai/). Each conversation gets a thread ID and its own `StandardThread` actor. Send a message, let the agent handle it, and reuse the ID to pick up the conversation later. Terse stores the thread’s messages, queue, files and agent state in SQLite.

**Package** · `@standardagents/terse-durable-actors-runtime`

**Distribution** · Private GitHub repository. Installation requires read access to this repository, Node.js 22 or later, npm, and GitHub SSH authentication. The project installs the Terse CLI and Bun locally.

## Run your first agent

Create a host project from the versioned runtime. The command permits npm 12 to fetch this one direct Git dependency.

```sh
npm exec --yes --allow-git=root --package=git+ssh://git@github.com/standardagents/terse-durable-actors-runtime.git#v0.1.1 -- terse-agents init my-actors
cd my-actors
npm install
npm run dev
```

Leave the actor server running. In a second terminal in `my-actors`, run:

```sh
npm run agent -- --list
npm run agent -- --thread first-thread standardagent-example/echo "Hello"
npm run agent -- --thread first-thread standardagent-example/echo "Hello again"
```

The replies are `[turn 1] Hello` and `[turn 2] Hello again`. The example uses a deterministic handler and needs no model key. Restart the actor server in the same directory and send another message with `--thread first-thread` to see the counter continue. Omit `--thread` to create a new conversation.

The generated project contains an actor entry point in `src/actor.ts`, the echo agent in `agents/packed/`, and a versioned runtime tarball in `vendor/`. Keep the tarball and lockfile with your application so its build can install the private runtime without a GitHub credential.

## Run your own packed agent

1. Install the packed agent into the host with `npm install <agent-package-or-tarball>`, or copy its package directory under `agents/packed/`.
2. Start or restart `npm run dev`. The discovery step recognizes packages with the `standardagent` keyword and manifest section, and generates static imports for Terse’s bundler.
3. Run `npm run agent -- --list`. Use the exact entry name it prints, including the package scope if present.

```sh
npm run agent -- --thread support-42 '@your-org/support/triage' 'How do I reset my account?'
```

Install trusted packages only. Their handlers, tools and provider implementations execute as application code inside the actor. For a model-backed agent, give the actor the provider credentials named by that package. Set `THREAD_INSTANCE_ENV` to a JSON object containing those environment values, using your local actor project’s `.env` or Terse project secrets. Keep credentials out of the agent package and frontend.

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

The client defaults to the local Terse server on port 7100. For a different port, run `npm run dev -- --port 17130` and set `TERSE_ACTOR_URL=http://127.0.0.1:17130/v1/projects/local/actors` in the **calling** process. To connect to a hosted project, set that process’s `TERSE_ACTOR_URL` and `TERSE_API_KEY`. Your backend authenticates the end user and controls which thread IDs they can access.

## Deploy on Terse Cloud

1. Sign in with `npx terse auth login` from the host project.
2. Obtain the `terse.config.json` for the hosted project you intend to deploy to. For a new project, run the [Terse CLI](https://docs.useterse.ai/reference/cli) command `terse init <new-project-name>` in an empty parent directory, then copy the generated `terse.config.json` into your host project. Verify the project ID before deploying.
3. In the host, set any required project secrets with `npx terse secrets add THREAD_INSTANCE_ENV`. For encrypted checkpoints, also set `THREAD_STORAGE_KEY` to a stable base64-encoded 32-byte key. Secret thread environment overrides require encryption. Preserve the key across deployments to keep existing checkpoints readable.
4. Run `npm run deploy`. Set the actor URL printed by Terse and a project-authorized API key on your calling backend.

## Packed HTTP endpoints

The optional Node gateway exposes agent-defined routes at `/threads/{id}/{path}`. Import `createGateway` from `@standardagents/terse-durable-actors-runtime/gateway` and pass a map of caller IDs to bearer tokens. From a repository checkout you can also run `npm run gateway` with that map in `THREAD_BEARERS` and the listening address in `HOST` and `PORT`. Use HTTPS for external traffic. The example exposes `GET /threads/first-thread/count` to the thread owner (the CLI uses `cli-user` by default).

## Develop and verify the runtime

```sh
git clone git@github.com:standardagents/terse-durable-actors-runtime.git
cd terse-durable-actors-runtime
npm ci
npm test
npm run typecheck
npm run dev
```

The checkout is also a runnable actor project. In a second terminal, `npm run example` sends two messages to a fresh thread and checks the durable counter.

The implementation targets the [Standard Agent Specification 0.2.0 core runtime](https://standardagentspec.org/0.2.0/infrastructure/runtime) and [packed package format](https://standardagentspec.org/0.2.0/distribution/packaging). The conformance adapter declares the core profile only. To run the official installed suite, build the matching [conformance repository](https://github.com/standardagents/conformance) in a sibling directory named `conformance`, then run `npm run conformance -- --pm npm`. The runner also accepts `pnpm` or `yarn` and writes JSON reports under `conformance/results/`.

For v0.1.0, the installed npm run passed all 2,382 core checks (2,133 MUST and 249 SHOULD) against suite commit `44972d0`. The harness separately recorded a 60-second intermediate wait in `subagents.injection.hidden` on profile `p1`: it waits for a third request before sending the follow-up that produces that request. All assertions for that scenario passed.
