# Multica fork (paswolf) — local workflow. `just` lists the recipes.
#
#   main          upstream mirror; never edited, only reset to upstream/main
#   local/stable  the stack: every fork patch rebased onto the newest upstream
#                 release tag. Fork default branch and the only build source.
#   tags          v<upstream-release>-paswolf.<n> on the stack tip
#   patches       generated `git format-patch` series in ../multica-patches
#
# Release flow: `just upgrade`, then `just release`, then push/publish.

set shell := ["bash", "-uc"]

stack         := "local/stable"
patches       := `realpath -m ../multica-patches`
upstream      := "upstream"
fork          := "origin"
fork_repo     := "paswolf/multica"
upstream_repo := "multica-ai/multica"
images        := "ghcr.io/paswolf"
chart_dir     := "deploy/helm/multica"
dist          := "dist/paswolf"
paswolf_tag   := `git tag -l '*-paswolf.*' --sort=-v:refname | head -1`

# abort with a clear message when the worktree is dirty
_clean:
    @git diff --quiet && git diff --cached --quiet || { echo "worktree is dirty — commit or stash first"; exit 1; }

# where you are relative to upstream
status:
    #!/usr/bin/env bash
    set -euo pipefail
    base=$(git describe --tags --abbrev=0 "{{upstream}}/main")
    printf 'branch            %s\n' "$(git branch --show-current)"
    printf 'upstream tip      %s  (%s)\n' "$(git log --format=%h -1 {{upstream}}/main)" "$base"
    printf 'stack             %s  = %s commit(s) on top of %s\n' "{{stack}}" "$(git rev-list --count "$base..{{stack}}")" "$base"
    printf 'paswolf tags      %s\n' "$(git tag -l '*-paswolf.*' | tail -3 | tr '\n' ' ')"
    if git diff --quiet && git diff --cached --quiet; then printf 'worktree          clean\n'; else printf 'worktree          DIRTY\n'; fi

# add the upstream remote on a fresh clone (a fork clone only has origin)
bootstrap:
    @git remote | grep -qx {{upstream}} || git remote add {{upstream}} git@github.com:{{upstream_repo}}.git
    @echo "remotes: $(git remote | tr '\n' ' ')"

# fetch upstream refs and tags
sync: bootstrap
    git fetch {{upstream}} --prune --tags
    @echo "upstream tip: $(git log --format='%h %s' -1 {{upstream}}/main)"

# make main a pristine copy of upstream again (drops local commits on main)
reset-main:
    git switch main
    git reset --hard "{{upstream}}/main"
    @echo "main == upstream/main. Publish with: git push --force-with-lease {{fork}} main"

# rebase the stack onto the newest upstream release tag
rebase: _clean
    #!/usr/bin/env bash
    set -euo pipefail
    base=$(git describe --tags --abbrev=0 "{{upstream}}/main")
    git switch "{{stack}}"
    git rebase "$base"
    echo "stack rebased onto $base"

# fast local verification: frontend typecheck/lint/tests and script tests
test:
    pnpm typecheck
    pnpm lint
    pnpm test
    pnpm test:scripts

# full verification, including Go tests and Playwright (needs the dev DB)
test-full:
    make check

# dependency gate: no critical anywhere, no high in runtime dependencies
audit:
    pnpm audit --audit-level=critical
    pnpm audit --prod --audit-level=high
    cd server && go tool govulncheck ./...

# tag the stack as v<upstream-release>-paswolf.<n>
tag:
    #!/usr/bin/env bash
    set -euo pipefail
    [ "$(git branch --show-current)" = "{{stack}}" ] || { echo "switch to {{stack}} first"; exit 1; }
    base=$(git describe --tags --abbrev=0 "{{upstream}}/main")
    n=$(git tag -l "${base}-paswolf.*" | sed 's/.*paswolf\.//' | sort -n | tail -1)
    t="${base}-paswolf.$(( ${n:-0} + 1 ))"
    git tag -a "$t" -m "paswolf patches on $base" "{{stack}}"
    echo "tagged $t"

# regenerate the patch series from the stack
export-series:
    #!/usr/bin/env bash
    set -euo pipefail
    base=$(git describe --tags --abbrev=0 "{{upstream}}/main")
    mkdir -p "{{patches}}"
    rm -f "{{patches}}"/*.patch
    git format-patch --base="$base" -o "{{patches}}" "$base..{{stack}}" >/dev/null
    ls -1 "{{patches}}"/*.patch

# prove the series applies to the release tag and reconstructs the stack
verify:
    #!/usr/bin/env bash
    set -euo pipefail
    base=$(git describe --tags --abbrev=0 "{{upstream}}/main")
    patches="{{patches}}"
    cleanup() {
        git worktree remove --force /tmp/multica-verify-base 2>/dev/null || true
        git worktree remove --force /tmp/multica-verify-tip 2>/dev/null || true
        git worktree prune
    }
    cleanup
    git worktree add --detach --force /tmp/multica-verify-base "$base" >/dev/null
    if ! ( cd /tmp/multica-verify-base && git am "$patches"/*.patch >/tmp/multica-am.log 2>&1 ); then
        echo "git am FAILED on $base:"
        tail -12 /tmp/multica-am.log
        ( cd /tmp/multica-verify-base && git am --abort ) 2>/dev/null || true
        cleanup
        exit 1
    fi
    echo "git am on $base: clean"
    git worktree add --detach --force /tmp/multica-verify-tip "{{stack}}" >/dev/null
    if diff -r -x .git -q /tmp/multica-verify-base /tmp/multica-verify-tip >/tmp/multica-diff.log 2>&1; then
        echo "series == stack: OK"
    else
        echo "series DIFFERS from stack:"
        head -10 /tmp/multica-diff.log
        cleanup
        exit 1
    fi
    cleanup

# the whole new-release flow
upgrade: sync _clean
    #!/usr/bin/env bash
    set -euo pipefail
    just rebase
    just test
    just tag
    just export-series
    just verify
    echo
    echo "next:"
    echo "  just push"
    echo "  just publish"

# push the stack and its tags to your fork (a rebase rewrites history, so lease)
push: _clean
    git push --force-with-lease {{fork}} main
    git push --force-with-lease {{fork}} {{stack}} --tags

# commit + push the regenerated series repo
publish:
    #!/usr/bin/env bash
    set -euo pipefail
    t=$(git tag -l '*-paswolf.*' | tail -1)
    cd "{{patches}}"
    git add -A
    if ! git diff --cached --quiet; then
        git commit -m "series for ${t:-update}"
    fi
    git push

# ─── artifacts ──────────────────────────────────────────────────────────────
# Everything is built locally; no upstream release artifact is consumed.

# GoReleaser CLI archives + checksums for all release targets, no publishing
build-cli tag=paswolf_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    [ -n "$tag" ] || { echo "no *-paswolf.* tag found: create one with 'just tag'" >&2; exit 1; }
    git rev-parse -q --verify "refs/tags/$tag" >/dev/null || { echo "no such tag: $tag" >&2; exit 1; }
    rm -rf "{{dist}}/cli"
    notes=$(mktemp)
    trap 'rm -f "$notes"' EXIT
    printf '# %s\n\nLocal fork build from the paswolf stack.\n' "$tag" > "$notes"
    GORELEASER_CURRENT_TAG="$tag" goreleaser release --clean --skip=publish --release-notes "$notes"
    mkdir -p "{{dist}}/cli"
    shopt -s nullglob
    mv dist/*.tar.gz dist/*.zip dist/checksums.txt "{{dist}}/cli"/

# Sign a trusted, locally built checksum manifest. Never sign a manifest downloaded from a release.
sign-cli manifest="dist/paswolf/cli/checksums.txt":
    #!/usr/bin/env bash
    set -euo pipefail
    manifest="{{manifest}}"
    key="${PASWOLF_SIGNING_KEY:-${XDG_CONFIG_HOME:-$HOME/.config}/multica/release/paswolf-signing.pem}"
    if [[ ! -r "$key" ]]; then
        echo "Release signing key not readable: $key" >&2
        exit 1
    fi
    signature=$(mktemp "${manifest}.sig.XXXXXX")
    trap 'rm -f "$signature"' EXIT
    openssl dgst -sha256 -sign "$key" -out "$signature" "$manifest"
    openssl dgst -sha256 -verify server/internal/cli/paswolf-release.pem -signature "$signature" "$manifest"
    mv "$signature" "$manifest.sig"

# create/update the fork GitHub release and attach the signed CLI archives
release-cli tag=paswolf_tag: (sign-cli)
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    [ -n "$tag" ] || { echo "no tag" >&2; exit 1; }
    cd "{{dist}}/cli"
    gh release view "$tag" --repo {{fork_repo}} >/dev/null 2>&1 || \
        gh release create "$tag" --repo {{fork_repo}} --title "$tag" --generate-notes --latest=false
    gh release upload "$tag" ./*.tar.gz ./*.zip checksums.txt checksums.txt.sig --repo {{fork_repo}} --clobber

# single-architecture images for local testing
build-images tag=paswolf_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    version="${tag#v}"
    commit=$(git rev-parse HEAD)
    date=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    platform="${PLATFORM:-linux/amd64}"
    docker buildx build --platform "$platform" --load -f Dockerfile \
        --build-arg VERSION="$version" --build-arg COMMIT="$commit" --build-arg DATE="$date" \
        -t {{images}}/multica-backend:"$tag" .
    docker buildx build --platform "$platform" --load -f Dockerfile.web \
        --build-arg NEXT_PUBLIC_APP_VERSION="$tag" \
        -t {{images}}/multica-web:"$tag" .
    docker buildx build --platform "$platform" --load -f Dockerfile.collab \
        -t {{images}}/multica-collab:"$tag" .

# multi-architecture images pushed to this fork's GHCR namespace
push-images tag=paswolf_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-paswolf\.[0-9]+$ ]] || { echo "expected a fork release tag" >&2; exit 1; }
    version="${tag#v}"
    commit=$(git rev-parse HEAD)
    date=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    platforms="${PLATFORMS:-linux/amd64,linux/arm64}"
    docker buildx build --platform "$platforms" --push -f Dockerfile \
        --build-arg VERSION="$version" --build-arg COMMIT="$commit" --build-arg DATE="$date" \
        -t {{images}}/multica-backend:"$tag" .
    docker buildx build --platform "$platforms" --push -f Dockerfile.web \
        --build-arg NEXT_PUBLIC_APP_VERSION="$tag" \
        -t {{images}}/multica-web:"$tag" .
    docker buildx build --platform "$platforms" --push -f Dockerfile.collab \
        -t {{images}}/multica-collab:"$tag" .

# After smoke-testing the versioned images, promote their existing manifests.
promote-images tag=paswolf_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-paswolf\.[0-9]+$ ]] || { echo "expected a fork release tag" >&2; exit 1; }
    for component in backend web collab; do
        docker buildx imagetools inspect "{{images}}/multica-${component}:$tag" >/dev/null
    done
    for component in backend web collab; do
        image="{{images}}/multica-${component}"
        docker buildx imagetools create -t "$image:latest" "$image:$tag"
    done

# package the chart with the fork tag as version + appVersion
package-chart tag=paswolf_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    version="${tag#v}"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    cp -a "{{chart_dir}}" "$tmp/multica"
    sed -i -E "s/^version:.*/version: ${version}/" "$tmp/multica/Chart.yaml"
    sed -i -E "s/^appVersion:.*/appVersion: \"${tag}\"/" "$tmp/multica/Chart.yaml"
    # Fork defaults become the packaged chart's own defaults; values.yaml in Git stays upstream's.
    python3 scripts/paswolf-chart-values.py "$tmp/multica/values.yaml" "$tmp/multica/values-paswolf.yaml"
    helm lint "$tmp/multica"
    mkdir -p "{{dist}}/chart"
    pkg="{{dist}}/chart/multica-${version}.tgz"
    helm package "$tmp/multica" --destination "{{dist}}/chart"
    # Refuse a package that would not deploy the fork's images and privacy defaults on its own.
    out=$(helm template multica "$pkg" --set collab.enabled=true)
    for want in \
        'DO_NOT_TRACK: "1"' \
        'ANALYTICS_DISABLED: "true"' \
        'MULTICA_VCS_INTEGRATION_ENABLED: "false"' \
        'MULTICA_THEME_REGISTRY_URL: "off"' \
        "image: \"{{images}}/multica-backend:${tag}\"" \
        "image: \"{{images}}/multica-web:${tag}\"" \
        "image: \"{{images}}/multica-collab:${tag}\""; do
        grep -qF "$want" <<<"$out" || { echo "packaged chart lacks: $want" >&2; rm -f "$pkg"; exit 1; }
    done
    ls -1 "$pkg"

# push the packaged chart to this fork's OCI registry
push-chart tag=paswolf_tag:
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    version="${tag#v}"
    helm push "{{dist}}/chart/multica-${version}.tgz" "oci://{{images}}/charts"

# build and publish every artifact for TAG (promotion to Latest stays manual)
release tag=paswolf_tag: _clean
    #!/usr/bin/env bash
    set -euo pipefail
    tag="{{tag}}"
    [ -n "$tag" ] || { echo "no tag" >&2; exit 1; }
    just build-cli "$tag"
    just release-cli "$tag"
    just push-images "$tag"
    just package-chart "$tag"
    just push-chart "$tag"
    echo
    echo "promote when verified:"
    echo "  just promote-images $tag"
    echo "  gh release edit $tag --repo {{fork_repo}} --latest"
