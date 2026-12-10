# Guest images

This directory is served at `/images/`. The guest reads both images in
ranges (HTTP Range requests), so only the blocks it touches are downloaded.

| File            | What                                              | Where it comes from |
| --------------- | ------------------------------------------------- | ------------------- |
| `debian.erofs`  | unkernel's Debian image: the guest's root, read-only (changes go to memory) | downloaded by `npm run setup` from the release of the pinned unkernel version, checked against its SHA-256 |
| `k8s.ext4`      | k3s, the offline container images and the boot scripts | built by `npm run build:disk` ([build/](../../build/)) |

Both are gitignored. The kernel is not here: Vite copies it from the
`unkernel` package into `assets/`.
