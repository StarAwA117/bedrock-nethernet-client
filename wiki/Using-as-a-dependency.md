# Using this package from two places

The repository **is** the package: `package.json` sits at the repository root, so there is no build
step and no `packages/` indirection to explain. That makes both of these work with the same tree.

## 1. A consumer that pins a commit

```bash
npm install github:StarAwA117/nethernet-bedrock-protocol
# or a specific commit
npm install github:StarAwA117/nethernet-bedrock-protocol#<sha>
```

`npm` clones the repository, reads `package.json`, installs the dependencies and links the result
into `node_modules`. Nothing is published, and `files` keeps the tarball small (`test/`, `examples/`,
`tools/`, `wiki/` are excluded).

## 2. A consumer that works on the code at the same time

```bash
# once, in the repository
npm link

# in the project that uses it
npm link nethernet-bedrock-protocol
```

`npm link` puts a symlink in `node_modules` that points at the working tree, so edits are picked up
on the next `require`. Alternatively, install the path directly — npm treats a directory as a
symlink when it is referenced by path:

```bash
npm install ../nethernet-bedrock-protocol
```

Check it:

```bash
ls -l node_modules/nethernet-bedrock-protocol   # -> symlink, not a copy
```

## 3. Keeping a checkout as the only source

If a script lives next to the checkout and must always use the working tree, require it by path:

```js
const { createClient } = require('../nethernet')   // whatever the checkout is called
```

This is what the examples in this repository do (`require('..')`), and it needs no installation.

A layout that keeps both at hand, without copying anything into `node_modules`:

```
project/
  nethernet/              the checkout
  script/                 your scripts
  node_modules/           shared dependencies
  node_modules/nethernet-bedrock-protocol -> ../nethernet   (npm link, or `ln -s`)
```

Scripts in `script/` then `require('nethernet-bedrock-protocol')` like any installed package, and
every edit in `nethernet/` takes effect immediately.

## Why not a monorepo

A `packages/*` layout only pays off with several published packages. Here it would force every
consumer to either publish to npm or use a subdirectory path (`npm install
github:user/repo#<sha>` cannot select a subdirectory), so the root stays the package.

## What must never be committed

The `.gitignore` covers the account-specific material:

| Pattern | Why |
| --- | --- |
| `credentials.json`, `nethernet-credentials.json` | Contains access and refresh tokens. Treat a leaked file as a compromised account and sign out everywhere. |
| `nethernet-identity.pem` | The relay's generated TLS identity. Regenerating changes the fingerprint the game pinned. |
| `*.log`, `captures/`, `*.bin`, `*.jsonl` | Raw traffic captures contain tokens, xuids and room identifiers. |

Before pushing a repository that ever ran against a real room, verify nothing sensitive remains:

```bash
git grep -nE 'eyJ[A-Za-z0-9_-]{20,}|[0-9]{16}' $(git rev-list --all) -- . | head
```

## Releasing

```bash
npm version patch      # or minor/major
npm publish            # requires an npm account; skip if consumers install from GitHub
git push --follow-tags
```