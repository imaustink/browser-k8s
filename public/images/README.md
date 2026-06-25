# Guest images

This directory is served at `/images/`. Drop the guest disk image the
frontend should boot here, e.g. `linux.iso`.

The frontend chooses the image via environment variables at build/dev time
(see [.env.example](../.env.example)):

| Variable            | Meaning                                               |
| ------------------- | ----------------------------------------------------- |
| `VITE_IMAGE_TYPE`   | `iso` \| `hda` \| `bzimage` \| `filesystem`           |
| `VITE_IMAGE_URL`    | URL/path to the image, e.g. `/images/k8s-node.img`    |
| `VITE_IMAGE_ASYNC`  | `true` to stream large images via HTTP range requests |
| `VITE_IMAGE_SIZE`   | Total size in bytes (required when async)             |
| `VITE_INITIAL_STATE`| Path to a `preboot.bin` v86 snapshot to fast-boot     |

You can also override the image at runtime with a query string:
`http://localhost:5173/?image=/images/other.iso`.

## Getting a starter image

To verify the terminal + emulator plumbing works before the k8s image is
built, use any small v86-compatible Linux image. The v86 project documents
how to obtain/build images:
<https://github.com/copy/v86#how-to-build-the-disk-images>.

Place it here as `linux.iso` (or set `VITE_IMAGE_URL`).

## The real k8s node image

The Kubernetes node image is produced by the pipeline in [`../build/`](../build/).
Its output (`k8s-node.img`) goes here, and a boot snapshot (`preboot.bin`)
goes in [`../public/`](../public/) so the page loads in seconds instead of
cold-booting for a minute.
