#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || -e "$1" ]]; then
  echo 'Usage: bash prepare-fixture.sh <new-application-directory>' >&2
  exit 2
fi
app="$(realpath -m "$1")"
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
transport=packages/projection-transport

pnpm exec turbo run build --filter=@redemeine/projection-transport... --force >&2
# The output may live on a different filesystem from the checkout.
pnpm --store-dir "$(pnpm store path)" --config.inject-workspace-packages=true --config.node-linker=hoisted \
  --filter @redemeine/projection-transport deploy --prod --offline "$app" >&2

# Modern deploy consumes the workspace lock. Keep the hoisted runtime tree, not
# the generated install metadata (which contains build-host paths).
rm -rf "$app/node_modules"/{.bin,.pnpm,.modules.yaml,.package-map.json,.pnpm-workspace-state-v1.json}
rm "$app"/{pnpm-lock.yaml,pnpm-workspace.yaml,README.md,package.json}
mkdir "$app/node_modules/@redemeine/projection-transport"
mv "$app/dist" "$app/node_modules/@redemeine/projection-transport/"
cp "$transport/package.json" "$app/node_modules/@redemeine/projection-transport/"
printf '{"type":"module","private":true}\n' > "$app/package.json"

# Transpile only the public synthetic example; its import stays a real Node
# resolution of the private runner export in the production dependency tree.
pnpm exec tsc --strict --skipLibCheck --module nodenext --target es2024 --types node \
  --rewriteRelativeImportExtensions --rootDir "$transport/examples/greenfield" \
  --outDir "$app" "$transport/examples/greenfield/main.ts" >&2
