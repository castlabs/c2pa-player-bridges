/**
 * @copyright
 * (c) 2025 netTrek GmbH & Co. KG – All rights reserved.
 *
 * This source code is part of the C2PA-HLS integration library.
 */

import { type C2paSdk, createC2pa, type Settings } from '@stardustproof/c2pa-web'
import { type Interval } from '@flatten-js/interval-tree'
import { type C2paManifestHelper } from './C2paManifestHelper'
import { type NamedLogger, withNamedLogger } from './utils/NamedLogger'

import wasmAssetUrl from '@stardustproof/c2pa-web/resources/c2pa.wasm'

export interface C2PAConfig {
    enableTrustListVerification: boolean
    /**
     * Operator-added user trust anchors. URL string, inline PEM string,
     * or array of either. Mapped into c2pa-web's
     * ``Settings.trust.userAnchors`` AND ``Settings.cawgTrust.userAnchors``.
     *
     * Successful chains via this list show
     * ``signing certificate trusted, found in User trust anchors`` in
     * ``validation_results`` (vs the ``... in System trust anchors``
     * variant for chains that match a system anchor).
     *
     * Only consulted when ``enableTrustListVerification`` is true.
     */
    userTrustAnchors?: string | string[]
    /**
     * System trust anchors (the C2PA conformance bundle slot). URL,
     * inline PEM, or array. Mapped into ``Settings.trust.trustAnchors``
     * AND ``Settings.cawgTrust.trustAnchors``.
     *
     * **Defaults to undefined** because the canonical C2PA conformance
     * URL ``https://contentcredentials.org/trust/anchors.pem`` is not
     * served with CORS headers and therefore cannot be fetched from a
     * browser context. Consumers who want those anchors must proxy
     * them same-origin (e.g. ``/api/cai-trust/anchors.pem``) and pass
     * the proxy URL here.
     *
     * When undefined, only ``userTrustAnchors`` is consulted; the
     * system slot is empty. Successful chains all show
     * ``... found in User trust anchors``.
     */
    systemTrustAnchors?: string | string[]
    /**
     * Optional EKU OID list URL/inline content for ``trust.trustConfig``.
     * Same CORS considerations as ``systemTrustAnchors``.
     */
    trustConfig?: string | string[]
    /**
     * Optional explicitly-allowed end-entity cert list (URL or inline,
     * or array). Mapped to ``trust.allowedList``.
     */
    allowedList?: string | string[]
}

export interface C2paBridge {
    getC2PAMetaByTimeCode: (timeCode: number) => C2paManifestHelper | null
    getTamperedWithIntervals: () => Interval[]
    libReady: () => boolean
    dispose: () => void
}

export class AbstractC2PABridge implements NamedLogger, C2paBridge {
    log!: (...args: any[]) => void
    warn!: (...args: any[]) => void
    error!: (...args: any[]) => void

    protected readonly config: C2PAConfig
    protected c2pa: C2paSdk | null = null
    protected c2paTookitSettings: Settings | null = null

    constructor (config: C2PAConfig = {
        enableTrustListVerification: false
    }) {
        withNamedLogger(this, 'AbstractC2PABridge')
        this.config = config
        this.initC2PA()
    }

    /**
     * Retrieves the C2PA manifest metadata associated with a specific timecode
     * of the currently playing stream.
     *
     * @param timeCode - The playback position in seconds.
     * @returns A C2PAManifestReader instance or null if not found.
     * @abstract
     */
    getC2PAMetaByTimeCode (timeCode: number): C2paManifestHelper | null {
        throw new Error('Method not implemented.')
    }

    /**
     * Returns a list of intervals that represent tampered (invalid) segments
     * in the current stream level.
     *
     * @returns An array of Interval objects for invalid segments.
     * @abstract
     */
    getTamperedWithIntervals (): Interval[] {
        throw new Error('Method not implemented.')
    }

    /**
     * Returns status of c2pa library (i.e. ready to use)
     */
    libReady (): boolean {
        return this.c2pa !== null
    }

    /**
     * Unregisters the fragment listener and disposes of the C2PA runtime.
     * Should be called when the adapter is no longer needed.
     */
    dispose (): void {
        this.c2pa?.dispose?.()
    }

    /**
     * Builds a c2pa-web `Settings` object from the bridge config's
     * trust knobs. Shape B per c2pa-rs semantics (system + user slots
     * are distinct; verifier consults system first, falls through to
     * user, returns `TrustAnchorType::System` or
     * `TrustAnchorType::User`).
     *
     * Both ``systemTrustAnchors`` and ``userTrustAnchors`` are
     * optional; whichever is provided is plumbed into the
     * corresponding slot for both ``[trust]`` and ``[cawg_trust]``.
     *
     * c2pa-web resolves URLs at SDK init time (see
     * `settingsToWasmJson`); inline PEM strings pass through. URL
     * fetches happen via browser ``fetch()`` so the URL must be
     * same-origin or CORS-permitting (see C2PAConfig docs).
     */
    private getToolkitSettings (): Settings {
        const userAnchors = this.config.userTrustAnchors
        const trustAnchors = this.config.systemTrustAnchors
        const allowedList = this.config.allowedList
        const trustConfig = this.config.trustConfig

        const trustBlock: Settings['trust'] = {}
        if (trustAnchors !== undefined) trustBlock.trustAnchors = trustAnchors
        if (userAnchors !== undefined) trustBlock.userAnchors = userAnchors
        if (allowedList !== undefined) trustBlock.allowedList = allowedList
        if (trustConfig !== undefined) trustBlock.trustConfig = trustConfig

        const cawgTrustBlock: Settings['cawgTrust'] = {}
        if (trustAnchors !== undefined) cawgTrustBlock.trustAnchors = trustAnchors
        if (userAnchors !== undefined) cawgTrustBlock.userAnchors = userAnchors

        return {
            trust: trustBlock,
            cawgTrust: cawgTrustBlock,
            verify: { verifyTrust: true },
        }
    }

    /**
     * Asynchronously initializes the C2PA runtime by loading the WebAssembly module
     * and spawning a dedicated validation worker.
     *
     * @internal
     */
    private initC2PA (): void {
        // eslint-disable-next-line no-restricted-globals
        setTimeout(async () => {
            if (this.config.enableTrustListVerification) {
                this.c2paTookitSettings = this.getToolkitSettings()
            }

            // First attempt: full settings (incl. trust anchors). When
            // an upstream trust-list URL 503s (e.g. the operator's
            // own /api/certs/ca/bundle endpoint while the keystore is
            // down), c2pa-web's settingsToWasmJson rejects and
            // createC2pa throws. Fall back to a no-trust init so the
            // player still renders + plays — verdicts will simply
            // resolve to `untrusted` for the session.
            try {
                this.c2pa = await createC2pa({
                    wasmSrc: wasmAssetUrl,
                    settings: this.c2paTookitSettings ?? undefined,
                })
                this.log('C2PA runtime initialized', this.c2paTookitSettings)
                this.onRuntimeReady()
                return
            } catch (err) {
                this.warn(
                    'C2PA runtime init with trust settings failed; ' +
                        'retrying without trust verification:',
                    err,
                )
            }

            try {
                this.c2paTookitSettings = null
                this.c2pa = await createC2pa({ wasmSrc: wasmAssetUrl })
                this.log('C2PA runtime initialized (no trust settings)')
                this.onRuntimeReady()
            } catch (err) {
                this.error('Failed to initialize c2pa:', err)
                this.dispose()
            }
        }, 1)
    }

    protected onRuntimeReady (): void {
        // to be overridden if needed
    }
}
