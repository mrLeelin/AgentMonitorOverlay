// Re-export the shared ACP transport so DSH callers keep their existing import path.
export { AcpConnection, AcpError, type AcpEvents, type AcpSpawn } from "../acp/connection.js";
