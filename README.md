<a href="https://www.useterse.ai/"><img src="docs/durable-actors.png" alt="Durable Actors by Terse" width="280"></a>

# Standard Agents on Terse Durable Actors

Run a packed [Standard Agent](https://standardagentspec.org/) on Terse. Each conversation runs in its own durable actor, which keeps messages, files, and agent state in SQLite. Reuse a thread ID to pick up where you left off, even after a restart.

## Try it locally

With Node.js 22+ and npm installed, start the actor server:

```sh
git clone https://github.com/standardagents/terse-durable-actors-runtime.git
cd terse-durable-actors-runtime
npm ci
npm run dev
```

In another terminal in the same directory, send two messages to the bundled echo agent. It runs without an API key.

```sh
npm run agent -- --thread demo standardagent-example/echo "Hello"
# [turn 1] Hello
npm run agent -- --thread demo standardagent-example/echo "Hello again"
# [turn 2] Hello again
```

## Run your own agent

1. Install a trusted packed agent with `npm install <package-or-tarball>`, or put its package directory under `agents/packed/`.
2. Restart `npm run dev`, then run `npm run agent -- --list` to see its entry name.
3. Send a message with `npm run agent -- --thread demo-2 <package/agent> "Hello"`.

For model-backed agents, set `THREAD_INSTANCE_ENV` in the host’s `.env` to a JSON object containing the provider credentials the agent expects.

[Create a standalone host](docs/runtime.md#create-a-standalone-host) · [Use the backend client](docs/runtime.md#call-it-from-a-backend) · [Deploy to Terse Cloud](docs/runtime.md#deploy-on-terse-cloud) · [Conformance](docs/runtime.md#conformance)
