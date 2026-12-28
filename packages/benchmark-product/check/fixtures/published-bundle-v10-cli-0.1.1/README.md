# A `/10` bundle from the published CLI

`bundle/` was written by `@colophon-claims/cli` 0.1.1, installed from npm with `@colophon-claims/core` 0.1.1 and `@colophon-claims/check` 0.2.2. No file in it came from this repository's source, and none was edited after `publish` wrote it. `src/characterization/checker-outputs.test.ts` pins what the checker prints for it.

It holds no benchmark result. The tasks are the CLI's bundled sample, and the imported records were written by hand so that the six cells cover all five import outcomes. No model was called.

The commands, each with `--workspace ./ws --principal fixture --draft published-v10` where the verb takes them:

```sh
colophon init
colophon draft create --name "Published format 10 fixture" --id published-v10
colophon sample init
colophon arm add --arm baseline --pinning '{"harness":{"id":"prediction-v1-baseline","version":"1.0.0"}}'
colophon arm add --arm sample --pinning '{"harness":{"id":"sample-uniform","version":"0.1.0"}}'
colophon quote
colophon lock --ack-sample-size --no-anchor
colophon run import --template
colophon run import --file ./dump/records.jsonl --source example-harness
colophon collect
colophon report
colophon publish
```

In template order the six records are: graded with `integrity` and `resolved` true, `ungradeable`, `error`, `timeout`, `unrun`, and graded with `resolved` false.

Running the commands again gives a different bundle, because `init` makes new keys and `lock` seals the time. Do not regenerate this one. To cover a later published version, add a directory beside it.
