import "server-only"

interface GcpClientOptions {
  credentials?: Record<string, unknown>
  projectId?: string
  [key: string]: string | number | Record<string, unknown> | undefined
}

export function getGcpClientOptions(): GcpClientOptions {
  const raw = process.env.GCP_SERVICE_ACCOUNT_JSON
  if (!raw) return {}

  const credentials = JSON.parse(raw) as Record<string, unknown>
  return { credentials, projectId: credentials.project_id as string | undefined }
}
