/**
 * Inner control-event payload codec. The WS frame `data` carries the BINARY protobuf
 * of the event's request/response message — exactly what the Go agent marshals/
 * unmarshals (proto.Marshal/Unmarshal in services/app/helper.go + common/response.go).
 *
 * The OUTER control frame stays JSON (decision 2 — see cf/src/do/frames.ts); only the
 * opaque `data` bytes are binary protobuf. Built from the generated protobuf-ts classes
 * (run `npm run gen:proto`). Replaces the skeleton JSON `jsonBytes`/`bytesJson`.
 */
import { Event } from './events'
import {
  StartFRPCRequest,
  StopFRPCRequest,
  UpdateFRPCRequest,
  RemoveFRPCRequest,
  UpgradeFrppRequest,
  InstallWorkerdRequest,
  CreateWorkerRequest,
  RemoveWorkerRequest,
  GetWorkerStatusRequest,
  GetWorkerStatusResponse,
} from './pb/api_client'
import { UpdateFRPSRequest, RemoveFRPSRequest } from './pb/api_server'
import { StartSteamLogRequest } from './pb/api_master'
import {
  CreateWireGuardRequest,
  UpdateWireGuardRequest,
  DeleteWireGuardRequest,
  GetWireGuardRuntimeInfoRequest,
  GetWireGuardRuntimeInfoResponse,
} from './pb/api_wg'

const enc = new TextEncoder()
const toBytes = (v: unknown): Uint8Array | undefined =>
  typeof v === 'string' ? enc.encode(v) : (v as Uint8Array | undefined)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Payload = any

/** Encode an event's request message to binary protobuf for the WS frame `data`. */
export function encodeReq(event: string, p: Payload): Uint8Array {
  switch (event) {
    case Event.START_FRPC:
      return StartFRPCRequest.toBinary(StartFRPCRequest.create({ clientId: p.clientId }))
    case Event.STOP_FRPC:
      return StopFRPCRequest.toBinary(StopFRPCRequest.create({ clientId: p.clientId }))
    case Event.UPDATE_FRPC:
      return UpdateFRPCRequest.toBinary(
        UpdateFRPCRequest.create({ clientId: p.clientId, serverId: p.serverId, config: toBytes(p.config), comment: p.comment, frpsUrl: p.frpsUrl }),
      )
    case Event.REMOVE_FRPC:
      return RemoveFRPCRequest.toBinary(RemoveFRPCRequest.create({ clientId: p.clientId }))
    case Event.UPDATE_FRPS:
      return UpdateFRPSRequest.toBinary(
        UpdateFRPSRequest.create({ serverId: p.serverId, config: toBytes(p.config), serverIp: p.serverIp, comment: p.comment, frpsUrls: p.frpsUrls }),
      )
    case Event.REMOVE_FRPS:
      return RemoveFRPSRequest.toBinary(RemoveFRPSRequest.create({ serverId: p.serverId }))
    case Event.UPGRADE_FRPP:
      return UpgradeFrppRequest.toBinary(
        UpgradeFrppRequest.create({ clientIds: p.clientIds ?? (p.clientId ? [p.clientId] : []) }),
      )
    case Event.INSTALL_WORKERD:
      return InstallWorkerdRequest.toBinary(InstallWorkerdRequest.create({ clientId: p.clientId, downloadUrl: p.downloadUrl }))
    case Event.CREATE_WORKER:
      return CreateWorkerRequest.toBinary(CreateWorkerRequest.create({ clientId: p.clientId, worker: p.worker }))
    case Event.REMOVE_WORKER:
      return RemoveWorkerRequest.toBinary(RemoveWorkerRequest.create({ clientId: p.clientId, workerId: p.workerId }))
    case Event.GET_WORKER_STATUS:
      return GetWorkerStatusRequest.toBinary(GetWorkerStatusRequest.create({ workerId: p.workerId }))
    case Event.CREATE_WIREGUARD:
      return CreateWireGuardRequest.toBinary(CreateWireGuardRequest.create({ wireguardConfig: p.wireguardConfig }))
    case Event.UPDATE_WIREGUARD:
      return UpdateWireGuardRequest.toBinary(UpdateWireGuardRequest.create({ wireguardConfig: p.wireguardConfig }))
    case Event.DELETE_WIREGUARD:
      return DeleteWireGuardRequest.toBinary(DeleteWireGuardRequest.create({ clientId: p.clientId, interfaceName: p.interfaceName, id: p.id }))
    case Event.GET_WIREGUARD_RUNTIME_INFO:
      return GetWireGuardRuntimeInfoRequest.toBinary(
        GetWireGuardRuntimeInfoRequest.create({ clientId: p.clientId, interfaceName: p.interfaceName, id: p.id }),
      )
    case Event.START_STREAM_LOG:
      return StartSteamLogRequest.toBinary(StartSteamLogRequest.create({ pkgs: p.pkgs ?? [] }))
    default:
      // PING and any data-less event: empty payload (valid empty protobuf message).
      return new Uint8Array(0)
  }
}

/** Decode an awaited agent reply (binary protobuf response) to a plain JSON object. */
export function decodeResp(event: string, bytes: Uint8Array | null): unknown {
  if (!bytes || bytes.length === 0) return null
  switch (event) {
    case Event.GET_WORKER_STATUS:
      return GetWorkerStatusResponse.toJson(GetWorkerStatusResponse.fromBinary(bytes))
    case Event.GET_WIREGUARD_RUNTIME_INFO:
      return GetWireGuardRuntimeInfoResponse.toJson(GetWireGuardRuntimeInfoResponse.fromBinary(bytes))
    default:
      return null
  }
}
