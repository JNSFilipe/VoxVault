# 0043. Faster generation: two CPU workers, q8 on ARM, fp32 on the GPU

- Status: accepted
- Date: 2026-12-19
- Amends: 0042 (the kept-audio key)

## Context

The owner reported that "Generate audio" takes a long time on a small note. Measured in the
owner's Obsidian on an Apple M2 (8 cores, 4 performance), with fixed sample paragraphs of about
430 characters and the `af_heart` voice, on engines built beside the running one:

| Setup | Audio seconds per second of work |
|---|---|
| CPU, q4f16, 4 threads | about 1.1, and 1 of 3 passages came out NaN and was remade with q8 (43 s instead of about 20 s) |
| CPU, q8, 4 threads | 1.07 to 1.08, no NaN |
| CPU, q8, 8 threads | 1.10 |
| Two q8 workers at once, 4 threads each | 1.66 |
| Two q8 workers at once, 2 threads each | 1.44 |

One worker leaves the CPU underused: more threads in it do not help, a second worker does.
On this CPU q8 is as fast as q4f16, which contradicts `kokoro.ts`'s earlier note (q8 about
2.5x slower than q4f16 on "a desktop CPU" with four threads, CPU not recorded). Apple Silicon
has fast int8 dot products; an x86 CPU may well still behave as the earlier note says.

On the GPU (WebGPU, Apple metal-3), with the GPU builds loaded from outside the vault for the
test:

| Build | Sample paragraphs | Real passages of the open note |
|---|---|---|
| fp16 | 2.04 to 2.35 | 3 of 24 NaN, each remade with q8 on the CPU; in a second run 1 of 10 NaN, the rest 1.5 to 2.2 |
| fp32 | 1.3 to 1.8 | 24 of 24 clean, 1.55 overall (232 s for 360 s of audio) |

The diagnostics log also shows fp16 on the GPU turning a passage to NaN on 2026-12-17, which
is why that build had been removed from this install. `weightsOrder` put fp16 first whenever
the adapter had `shader-f16`.

With Obsidian in the background on battery (another app frontmost), the same q8 CPU run on the
sample paragraphs fell from 1.08 to 0.14-0.15, reproducibly, while the GPU runs kept their
speed. That is consistent with macOS moving a background Chromium renderer to the efficiency
cores; the cause was not isolated (background and battery changed together).

The kept-audio key also hashed the weights build. A change of build orphaned every kept
passage, and a passage generated on one device was never found on a device using another
build, which breaks generating on a desktop for a synced phone.

## Decision

1. **Two workers while generating on a desktop CPU.** `generateAudio` starts a second
   `KokoroEngine` for the run when the main one runs on the CPU and the host is not mobile
   (`startGenerationHelper`), and `pregenerate` works the passages with both, each taking
   the next passage in reading order. The second worker synthesises through the same
   `CachedEngine` (`generate(chunk, signal, via)`), so its passages land in the same cache
   and a read asking for one shares it. It is disposed when the run ends. A voice change
   during the run sends the rest of its share back to the main engine. Reads are unchanged.

2. **q8 is the automatic CPU build on phones and ARM desktops** (`resolveWeights`,
   `cpuIsArm`), q4f16 elsewhere. Phones were already on q8.

3. **fp32 is the first GPU build** (`weightsOrder`), fp16 only when it is the one on disk or
   chosen by name. The panel marks fp32 "Best for this GPU" when a usable GPU is detected on a
   desktop. It stays out of the automatic choice, which never implies a 326 MB download.

4. **The kept-audio key is model, voice and text** (`audioIdentity`), not the weights build.
   Passages kept before this change are not found again and age out of the cache.

## Consequences

- Generating on a desktop CPU holds the model in memory twice while it runs.
- On a Mac, CPU generation is slow while Obsidian is in the background; the GPU is not.
- Not done: running the GPU and a CPU worker together while generating.
- Unmeasured: the two-worker gain on x86 desktops and on Macs with more performance cores,
  and whether q8 is faster or slower than q4f16 on x86 today.
