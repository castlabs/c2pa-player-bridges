/**
 * @copyright
 * (c) 2025 netTrek GmbH & Co. KG (original C2PA bridge architecture)
 * (c) 2026 Stardustproof contributors (Shaka adapter, fork)
 */

import { C2paHlsBridge } from './C2paHlsBridge'
import { C2paMp4Bridge } from './C2paMp4Bridge'
import { C2paShakaBridge } from './C2paShakaBridge'
import type {
    ShakaLikePlayer,
    ShakaLikeNetworkingEngine,
    ShakaResponseFilter,
    ShakaResponse,
    ShakaRequestContext,
    ShakaSegmentReferenceLike,
} from './C2paShakaBridge'
import { type C2paBridge, type C2PAConfig, AbstractC2PABridge } from './C2paBridge'
import { C2paManifestHelper } from './C2paManifestHelper'
import { C2paFormatedItemType, type C2PAValidationStatus } from './C2paManifestHelper'

export {
    AbstractC2PABridge,
    C2paHlsBridge,
    C2paMp4Bridge,
    C2paShakaBridge,
    C2paManifestHelper,
    C2paFormatedItemType,
    type C2paBridge,
    type C2PAConfig,
    type C2PAValidationStatus,
    type ShakaLikePlayer,
    type ShakaLikeNetworkingEngine,
    type ShakaResponseFilter,
    type ShakaResponse,
    type ShakaRequestContext,
    type ShakaSegmentReferenceLike,
}
