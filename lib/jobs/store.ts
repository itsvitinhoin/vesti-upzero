import "server-only"

import { Firestore } from "@google-cloud/firestore"
import { randomUUID } from "node:crypto"
import { getGcpClientOptions } from "@/lib/gcp-credentials"
import type { CatalogSyncProgress, CatalogSyncRequest } from "@/lib/sync/catalog-sync"
import type { ColorTermsProgress, ColorTermsSyncRequest } from "@/lib/sync/color-terms-sync"

export type JobKind = "catalog" | "color-terms"
export type JobStatus = "queued" | "running" | "done" | "error"

const MAX_LIVE_PRODUCTS = 50
const FIRESTORE_MAX_DOC_BYTES = 900_000 // margem abaixo do limite real de 1.048.576 bytes

type StoredCatalogRequest = Omit<CatalogSyncRequest, "credentials">
type StoredColorTermsRequest = Omit<ColorTermsSyncRequest, "credentials">

export interface JobDoc {
  jobId: string
  kind: JobKind
  status: JobStatus
  createdAt: string
  updatedAt: string
  request: StoredCatalogRequest | StoredColorTermsRequest
  progress: CatalogSyncProgress | ColorTermsProgress | { type: "queued" }
  recentProducts?: unknown[]
  stats?: unknown
  report?: unknown
  errorMessage?: string
}

let firestore: Firestore | null = null

function getFirestore(): Firestore {
  if (!firestore) {
    firestore = new Firestore(getGcpClientOptions())
    firestore.settings({ ignoreUndefinedProperties: true })
  }
  return firestore
}

function jobsCollection() {
  return getFirestore().collection("jobs")
}

function stripCredentials<T extends { credentials?: unknown }>(payload: T): Omit<T, "credentials"> {
  const { credentials, ...rest } = payload
  return rest
}

function byteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8")
}

// O relatorio de catalogos grandes (um item por produto) pode passar do limite de 1MB
// por documento do Firestore. Quando isso acontece, corta a lista detalhada e mantem
// as estatisticas agregadas (que sao o que a tela realmente usa para mostrar o resultado).
function shrinkReportForFirestore(report: unknown): unknown {
  if (!report || typeof report !== "object" || Array.isArray(report)) return report
  if (byteSize(report) <= FIRESTORE_MAX_DOC_BYTES) return report

  const { processedProducts, ...rest } = report as Record<string, unknown>
  if (!Array.isArray(processedProducts)) return report

  for (const keep of [200, 50, 10, 0]) {
    const candidate = {
      ...rest,
      processedProducts: processedProducts.slice(0, keep),
      processedProductsTotal: processedProducts.length,
      processedProductsTruncated: processedProducts.length > keep,
    }
    if (byteSize(candidate) <= FIRESTORE_MAX_DOC_BYTES) return candidate
  }

  return { ...rest, processedProducts: [], processedProductsTotal: processedProducts.length, processedProductsTruncated: true }
}

export async function createJob(
  kind: JobKind,
  payload: CatalogSyncRequest | ColorTermsSyncRequest,
): Promise<string> {
  const jobId = randomUUID()
  const now = new Date().toISOString()

  const doc: JobDoc = {
    jobId,
    kind,
    status: "queued",
    createdAt: now,
    updatedAt: now,
    request: stripCredentials(payload),
    progress: { type: "queued" },
  }

  await jobsCollection().doc(jobId).set(doc)
  return jobId
}

export async function markJobRunning(jobId: string): Promise<void> {
  await jobsCollection().doc(jobId).update({
    status: "running",
    updatedAt: new Date().toISOString(),
  })
}

export async function updateJobProgress(
  jobId: string,
  event: CatalogSyncProgress | ColorTermsProgress,
): Promise<void> {
  const update: Record<string, unknown> = {
    status: "running",
    progress: event,
    updatedAt: new Date().toISOString(),
  }
  if ("stats" in event && event.stats) update.stats = event.stats

  const product = "product" in event ? event.product : "term" in event ? event.term : null
  if (product) {
    const doc = await jobsCollection().doc(jobId).get()
    const existing = (doc.data() as JobDoc | undefined)?.recentProducts ?? []
    update.recentProducts = [...existing, product].slice(-MAX_LIVE_PRODUCTS)
  }

  await jobsCollection().doc(jobId).update(update)
}

export async function completeJob(jobId: string, report: unknown): Promise<void> {
  await jobsCollection().doc(jobId).update({
    status: "done",
    report: shrinkReportForFirestore(report),
    progress: { type: "done" },
    updatedAt: new Date().toISOString(),
  })
}

export async function failJob(jobId: string, message: string): Promise<void> {
  await jobsCollection().doc(jobId).update({
    status: "error",
    errorMessage: message,
    progress: { type: "fatal_error", message },
    updatedAt: new Date().toISOString(),
  })
}

export async function getJob(jobId: string): Promise<JobDoc | null> {
  const doc = await jobsCollection().doc(jobId).get()
  if (!doc.exists) return null
  return doc.data() as JobDoc
}
