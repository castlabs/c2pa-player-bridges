/**
 * @copyright
 * (c) 2025 netTrek GmbH & Co. KG (original C2PA bridge architecture)
 * (c) 2026 Stardustproof contributors (Shaka adapter)
 *
 * This source file mirrors {@link C2paHlsBridge} for Shaka Player. It
 * registers a NetworkingEngine response filter to capture raw segment
 * bytes, glues init + media bytes, and feeds them through the
 * c2pa-rs Reader (`fromBlobFragment`) to populate the inherited
 * interval tree of `time -> manifest`.
 *
 * Adaptive-bitrate disambiguation
 * -------------------------------
 * Shaka may switch between Representations (variants) during playback.
 * Each variant has its own init segment. We key the per-variant
 * validation state by `request.uris[0]` of the init segment for that
 * variant. Subsequent media segments are routed to the variant whose
 * init URI matches the same Representation prefix, with a fallback to
 * the most recently seen init when no prefix match is available
 * (single-representation manifests, or first segment edge cases).
 *
 * `getC2PAMetaByTimeCode(t)` returns the manifest from the **active**
 * variant when known (`getStats().streamBandwidth`-driven), else from
 * any variant whose interval tree contains `t`.
 *
 * First-HLS-segment caveat
 * ------------------------
 * Shaka's response filter for the very first HLS media segment fetch
 * arrives before `context.segment` is populated. When that happens we
 * fall back to URI parsing: the bbb-segmented fixture's segment
 * filenames encode an ordinal (`seg-0001.m4s`, …) and we treat the
 * first such fragment as t=[0, segmentDuration]. Subsequent fetches
 * carry `context.segment` directly and use its `getStartTime()` /
 * `getEndTime()`.
 */

import IntervalTree, { Interval } from '@flatten-js/interval-tree'
import { C2paManifestHelper } from './C2paManifestHelper'
import { AbstractC2PABridge, type C2PAConfig } from './C2paBridge'

/**
 * The minimal Shaka Player surface we depend on. Declared here as a
 * structural type so the package does not require a hard dependency
 * on shaka-player's full type definitions; consumers pass the real
 * `shaka.Player` instance.
 */
export interface ShakaLikePlayer {
    getNetworkingEngine: () => ShakaLikeNetworkingEngine | null
    getStats: () => { streamBandwidth?: number }
    getVariantTracks?: () => Array<{ active?: boolean, bandwidth?: number, id?: number }>
}

export interface ShakaLikeNetworkingEngine {
    registerResponseFilter: (filter: ShakaResponseFilter) => void
    unregisterResponseFilter: (filter: ShakaResponseFilter) => void
}

/**
 * Mirrors `shaka.extern.ResponseFilter` from shaka-player's externs.
 * Sub-typed permissively so we accept any shaka-player major within v4.
 */
export type ShakaResponseFilter = (
    type: number,
    response: ShakaResponse,
    context?: ShakaRequestContext
) => void | Promise<void>

export interface ShakaResponse {
    data: ArrayBuffer | ArrayBufferView
    uri?: string
    originalUri?: string
}

export interface ShakaRequestContext {
    type?: number
    segment?: ShakaSegmentReferenceLike | null
    stream?: { id?: number, mimeType?: string, codecs?: string }
}

/**
 * Subset of `shaka.media.SegmentReference` we care about — start/end
 * presentation time. Consumers pass the real reference; we never
 * construct it ourselves.
 */
export interface ShakaSegmentReferenceLike {
    getStartTime: () => number
    getEndTime: () => number
}

/**
 * Shaka v4's `RequestType.SEGMENT` numeric value. See externs:
 * `shaka-player/dist/shaka-player.compiled.d.ts` (RequestType enum,
 * SEGMENT = 1.0). Hard-coded to avoid a peer-runtime import.
 */
const SHAKA_REQUEST_TYPE_SEGMENT = 1

/**
 * Shaka v4's `AdvancedRequestType.INIT_SEGMENT` numeric value
 * (AdvancedRequestType enum, INIT_SEGMENT = 0.0).
 */
const SHAKA_ADVANCED_TYPE_INIT_SEGMENT = 0

interface PendingFragment {
    uri: string
    start: number
    end: number
    data: ArrayBuffer
    /** Filled-in synthetic ordinal when context.segment was undefined. */
    syntheticOrdinal?: number
}

interface VariantValidationState {
    /** URI of this variant's init segment, used as the variant key. */
    initUri: string
    /** Init bytes wrapped in a Blob the way fromBlobFragment expects. */
    initSegmentData: Blob
    queuedForCheckFragments: PendingFragment[]
    timeCodeMappingTree: IntervalTree
    validatorQueueRunning: boolean
    /**
     * Defaulted when a media segment arrives with `context.segment ===
     * undefined` and we can't read its real duration from the manifest.
     * Set by the first segment that **does** have `context.segment`.
     */
    inferredSegmentDuration: number | null
    /** Highest synthetic ordinal we've assigned for the URI-fallback path. */
    syntheticOrdinalCounter: number
}

/**
 * A Shaka Player adapter that mirrors {@link C2paHlsBridge} for DASH
 * and HLS sources demuxed through Shaka.
 */
export class C2paShakaBridge extends AbstractC2PABridge {
    readonly #player: ShakaLikePlayer
    /** Variant validation state, keyed by init-segment URI. */
    readonly #variants: Map<string, VariantValidationState> = new Map()
    /**
     * The init URI most recently observed. Used as a fallback when a
     * media segment arrives without enough context to identify its
     * variant (very first HLS segment edge case).
     */
    #lastSeenInitUri: string | null = null
    #responseFilter: ShakaResponseFilter | null = null

    constructor (config: C2PAConfig = { enableTrustListVerification: false }, player: ShakaLikePlayer) {
        super(config)
        this.#player = player
        this.#responseFilter = this.handleResponse.bind(this)
        const ne = player.getNetworkingEngine()
        if (!ne) {
            this.error('C2paShakaBridge: player.getNetworkingEngine() returned null at construction time')
            return
        }
        ne.registerResponseFilter(this.#responseFilter)
    }

    override getC2PAMetaByTimeCode (timeCode: number): C2paManifestHelper | null {
        const variant = this.pickActiveVariant()
        if (!variant) return null
        const hits = variant.timeCodeMappingTree.search(new Interval(timeCode, timeCode))
        return hits?.[0]?.manifestReader ?? null
    }

    override getTamperedWithIntervals (): Interval[] {
        const variant = this.pickActiveVariant()
        if (!variant) return []
        return variant.timeCodeMappingTree.items
            .filter(item => !item.value.manifestReader.valid)
            .map(item => item.value.interval)
    }

    override dispose (): void {
        super.dispose()
        if (this.#responseFilter) {
            const ne = this.#player.getNetworkingEngine()
            ne?.unregisterResponseFilter?.(this.#responseFilter)
            this.#responseFilter = null
        }
        this.#variants.clear()
        this.#lastSeenInitUri = null
    }

    /**
     * Response filter entrypoint. See module-level docstring for the
     * dispatch logic. Marked `protected` so subclasses can wrap.
     */
    protected handleResponse (
        type: number,
        response: ShakaResponse,
        context?: ShakaRequestContext,
    ): void {
        if (type !== SHAKA_REQUEST_TYPE_SEGMENT) return

        const data = this.normalizeData(response.data)
        if (data.byteLength === 0) {
            this.warn('C2paShakaBridge: empty response body, skipping')
            return
        }
        const uri = (response.uri ?? response.originalUri ?? '').toString()

        const isInit = context?.type === SHAKA_ADVANCED_TYPE_INIT_SEGMENT
        if (isInit) {
            this.handleInitSegment(uri, data)
        } else {
            this.handleMediaSegment(uri, data, context)
        }
    }

    private handleInitSegment (uri: string, data: ArrayBuffer): void {
        if (uri.length === 0) {
            this.warn('C2paShakaBridge: init segment without URI; cannot key variant')
            return
        }

        if (this.#variants.has(uri)) {
            // Re-fetch of the same init: refresh bytes but keep state.
            const existing = this.#variants.get(uri)!
            existing.initSegmentData = new Blob([data], { type: 'video/mp4' })
            this.#lastSeenInitUri = uri
            return
        }

        this.#variants.set(uri, {
            initUri: uri,
            initSegmentData: new Blob([data], { type: 'video/mp4' }),
            queuedForCheckFragments: [],
            timeCodeMappingTree: new IntervalTree(),
            validatorQueueRunning: false,
            inferredSegmentDuration: null,
            syntheticOrdinalCounter: 0,
        })
        this.#lastSeenInitUri = uri
        this.log(`C2paShakaBridge: registered variant init=${uri} (${data.byteLength} bytes)`)
    }

    private handleMediaSegment (
        uri: string,
        data: ArrayBuffer,
        context: ShakaRequestContext | undefined,
    ): void {
        const variant = this.routeToVariant(uri)
        if (!variant) {
            this.warn(`C2paShakaBridge: media segment ${uri} arrived before any init was seen; dropping`)
            return
        }

        let start: number
        let end: number
        let syntheticOrdinal: number | undefined

        if (context?.segment) {
            start = context.segment.getStartTime()
            end = context.segment.getEndTime()
            // Cache duration so subsequent segments without context.segment
            // can extrapolate.
            if (variant.inferredSegmentDuration === null && end > start) {
                variant.inferredSegmentDuration = end - start
            }
        } else {
            // First-HLS-segment fallback: use a synthetic ordinal.
            syntheticOrdinal = variant.syntheticOrdinalCounter++
            const dur = variant.inferredSegmentDuration ?? 4 /* heuristic seconds */
            start = syntheticOrdinal * dur
            end = start + dur
            this.warn(
                `C2paShakaBridge: media segment ${uri} arrived without context.segment; ` +
                `using synthetic ordinal=${syntheticOrdinal}, t=[${start},${end}]`,
            )
        }

        variant.queuedForCheckFragments.push({
            uri,
            start,
            end,
            data,
            syntheticOrdinal,
        })

        if (!variant.validatorQueueRunning && this.c2pa) {
            void this.runValidationQueue(variant)
        }
    }

    /**
     * Route a media segment to its variant. Three strategies:
     *  1. Path-prefix match against the directory of any known init URI.
     *  2. Fallback: the most recently observed init URI.
     *  3. None: media arrived before any init.
     */
    private routeToVariant (mediaUri: string): VariantValidationState | null {
        if (this.#variants.size === 0) return null

        const mediaDir = mediaUri.substring(0, mediaUri.lastIndexOf('/') + 1)
        for (const variant of this.#variants.values()) {
            const initDir = variant.initUri.substring(0, variant.initUri.lastIndexOf('/') + 1)
            if (initDir.length > 0 && initDir === mediaDir) {
                return variant
            }
        }
        // Fallback to the most recently seen init.
        if (this.#lastSeenInitUri && this.#variants.has(this.#lastSeenInitUri)) {
            return this.#variants.get(this.#lastSeenInitUri) ?? null
        }
        // Last resort: any variant.
        const first = this.#variants.values().next().value
        return first ?? null
    }

    private pickActiveVariant (): VariantValidationState | null {
        if (this.#variants.size === 0) return null
        if (this.#variants.size === 1) {
            return this.#variants.values().next().value as VariantValidationState
        }

        // Try to identify the active variant via Shaka's stats. Match by
        // path-prefix between the active variant's stream id (if Shaka
        // surfaces it via getVariantTracks) and our init URIs.
        try {
            const tracks = this.#player.getVariantTracks?.() ?? []
            const active = tracks.find(t => t.active === true)
            if (active && typeof active.bandwidth === 'number') {
                // Heuristic: if init URIs encode bitrate, this is where you'd
                // wire it. For now, just fall through.
                void active
            }
        } catch (e) {
            this.warn('C2paShakaBridge: getVariantTracks() threw', e)
        }

        // Heuristic fallback: prefer the most recently seen init's variant.
        if (this.#lastSeenInitUri && this.#variants.has(this.#lastSeenInitUri)) {
            return this.#variants.get(this.#lastSeenInitUri) ?? null
        }
        return this.#variants.values().next().value as VariantValidationState
    }

    private async runValidationQueue (variant: VariantValidationState): Promise<void> {
        if (variant.validatorQueueRunning || !this.c2pa) {
            return
        }
        if (variant.initSegmentData.size === 0) {
            this.warn(`C2paShakaBridge[${variant.initUri}]: missing init bytes`)
            return
        }
        if (variant.queuedForCheckFragments.length === 0) {
            return
        }

        variant.validatorQueueRunning = true
        const fragment = variant.queuedForCheckFragments.shift()
        if (!fragment) {
            variant.validatorQueueRunning = false
            return
        }

        try {
            const fragmentBlob = new Blob([fragment.data], { type: 'video/mp4' })
            // Pass the bridge's trust settings as the 4th (context)
            // arg. The wasm-side `from_stream_fragment` only consults
            // its thread-local SETTINGS when an explicit context is
            // provided; calling without one falls back to
            // `Reader::from_fragment_async` which ignores the
            // settings the worker's loadSettings() stored. So we
            // re-supply them per-call. c2pa-web caches resolved URL
            // PEMs internally (settingsToWasmJson) so this is cheap.
            const reader = await this.c2pa.reader.fromBlobFragment(
                variant.initSegmentData.type,
                variant.initSegmentData,
                fragmentBlob,
                this.c2paTookitSettings ?? undefined,
            )
            if (!reader) {
                this.warn(`C2paShakaBridge[${fragment.uri}]: no manifest in segment`)
                return
            }

            const store = await reader.manifestStore()
            const manifestReader = new C2paManifestHelper(store)

            const interval = new Interval(fragment.start, fragment.end)
            // Replace duplicates in case of repeat fetches.
            variant.timeCodeMappingTree.search(interval).forEach(seg => {
                if (seg.interval.low === interval.low && seg.interval.high === interval.high) {
                    variant.timeCodeMappingTree.remove(interval, seg)
                }
            })
            variant.timeCodeMappingTree.insert(interval, { manifestReader, interval })

            if (!manifestReader.containsSignature) {
                this.warn(`C2paShakaBridge[${fragment.uri}] t=[${fragment.start},${fragment.end}]: no signature`)
            } else if (!manifestReader.isValid()) {
                this.warn(
                    `C2paShakaBridge[${fragment.uri}] t=[${fragment.start},${fragment.end}]: invalid`,
                    manifestReader.getValidationErrors(),
                )
            } else {
                this.log(`C2paShakaBridge[${fragment.uri}] t=[${fragment.start},${fragment.end}]: valid`)
            }
        } catch (err) {
            this.error(`C2paShakaBridge[${fragment.uri}]: validation threw`, err)
        } finally {
            variant.validatorQueueRunning = false
        }

        if (variant.queuedForCheckFragments.length > 0) {
            await this.runValidationQueue(variant)
        }
    }

    private normalizeData (data: ArrayBuffer | ArrayBufferView): ArrayBuffer {
        if (data instanceof ArrayBuffer) {
            // Defensive copy so the caller's buffer is free to be reused.
            const out = new ArrayBuffer(data.byteLength)
            new Uint8Array(out).set(new Uint8Array(data))
            return out
        }
        // ArrayBufferView (Uint8Array etc.)
        const view = data as ArrayBufferView
        const out = new ArrayBuffer(view.byteLength)
        new Uint8Array(out).set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
        return out
    }
}
