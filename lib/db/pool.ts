import { Pool, type PoolClient, type PoolConfig } from "pg"

/**
 * Falhas que acontecem antes de a conexão ficar pronta (handshake TCP/TLS/startup do Postgres).
 * Nesse ponto nenhuma query foi enviada, então tentar de novo é seguro e idempotente.
 * Timeouts de espera na fila do pool ("timeout exceeded when trying to connect") ficam de fora
 * de propósito: repetir sob saturação só aumentaria a carga.
 */
const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN"])
const TRANSIENT_MESSAGES = [
  /Connection terminated unexpectedly/i,
  /Client network socket disconnected before secure TLS connection was established/i,
  /Connection terminated due to connection timeout/i,
  // Mesmo timeout de handshake quando vem direto do pg.Client (o pg-pool o reembala com a mensagem acima).
  /^timeout expired$/i,
  // Enviado pelo proxy do Neon (AuthError::UserTimeout) quando o startup/SCRAM não termina a tempo.
  // Ocorre antes de qualquer query, então repetir é seguro. Falha de senha (28P01) continua sem retry.
  /^Authentication timed out$/i,
]

export function isTransientConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true
  return TRANSIENT_MESSAGES.some((pattern) => pattern.test(error.message))
}

export const POOL_DEFAULTS = {
  max: 5,
  // Fecha conexões ociosas antes que o Neon/proxy ou a suspensão da função as derrubem silenciosamente.
  idleTimeoutMillis: 5_000,
  // Limite de cada tentativa de handshake (TCP + TLS + startup + SCRAM). Um handshake saudável com o
  // Neon leva bem menos de 1 s; passando disso o socket está travado e uma nova tentativa é mais rápida
  // do que continuar esperando. O despertar da compute é disparado na primeira tentativa.
  connectionTimeoutMillis: 5_000,
} satisfies PoolConfig

/**
 * Tempo máximo somado de todas as tentativas de abrir uma conexão. Sem esse teto, três handshakes
 * travados seguidos bloqueavam a renderização por ~3 × timeout (24,5 s com o limite anterior de 8 s).
 */
export const CONNECT_BUDGET_MS = 12_000

export type ConnectRetryOptions = {
  retries?: number
  baseDelayMs?: number
  /** Teto do tempo total; não inicia uma tentativa que não caberia nele. */
  budgetMs?: number
  /** Duração máxima de uma tentativa, usada para decidir se a próxima cabe no orçamento. */
  attemptTimeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  onRetry?: (error: unknown, attempt: number, elapsedMs: number) => void
  onRecovered?: (attempts: number, elapsedMs: number) => void
  onGiveUp?: (error: unknown, attempts: number, elapsedMs: number) => void
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function connectWithRetry<T>(
  connectOnce: () => Promise<T>,
  {
    retries = 2,
    baseDelayMs = 150,
    budgetMs = CONNECT_BUDGET_MS,
    attemptTimeoutMs = POOL_DEFAULTS.connectionTimeoutMillis,
    sleep = defaultSleep,
    now = Date.now,
    onRetry,
    onRecovered,
    onGiveUp,
  }: ConnectRetryOptions = {},
): Promise<T> {
  const startedAt = now()
  for (let attempt = 0; ; attempt++) {
    try {
      const connection = await connectOnce()
      if (attempt > 0) onRecovered?.(attempt + 1, now() - startedAt)
      return connection
    } catch (error) {
      if (!isTransientConnectionError(error)) throw error
      const elapsed = now() - startedAt
      const delay = baseDelayMs * 2 ** attempt
      if (attempt >= retries || elapsed + delay + attemptTimeoutMs > budgetMs) {
        onGiveUp?.(error, attempt + 1, elapsed)
        throw error
      }
      onRetry?.(error, attempt + 1, elapsed)
      await sleep(delay)
    }
  }
}

type ConnectCallback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void

/**
 * Envolve `pool.connect` para que Better Auth (Kysely → `pool.connect()`), Drizzle e `pool.query`
 * (que chama `this.connect(cb)` internamente) se recuperem de quedas pontuais no estabelecimento da conexão.
 */
export function installConnectRetry(pool: Pool, options: ConnectRetryOptions = {}): Pool {
  const connectOnce = Pool.prototype.connect.bind(pool) as () => Promise<PoolClient>
  const retrying = (callback?: ConnectCallback) => {
    const attempt = connectWithRetry(connectOnce, options)
    if (!callback) return attempt
    attempt.then(
      (client) => callback(undefined, client, (release) => client.release(release as boolean | Error | undefined)),
      (error: Error) => callback(error, undefined, () => {}),
    )
    return undefined
  }
  pool.connect = retrying as Pool["connect"]
  return pool
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? `${code}: ${error.message}` : error.message
}

export function createPool(config: PoolConfig, retry: ConnectRetryOptions = {}): Pool {
  const pool = new Pool({ ...POOL_DEFAULTS, ...config })
  // Sem listener, um erro em cliente ocioso vira exceção não tratada e derruba a instância.
  pool.on("error", (error) => {
    console.error(`[db] conexão ociosa encerrada pelo servidor (${describe(error)}); o pool vai abrir outra quando necessário.`)
  })
  return installConnectRetry(pool, {
    attemptTimeoutMs: pool.options.connectionTimeoutMillis,
    onRetry: (error, attempt, elapsedMs) => {
      console.warn(`[db] falha transitória ao conectar (${describe(error)}) após ${elapsedMs} ms; nova tentativa ${attempt}.`)
    },
    onRecovered: (attempts, elapsedMs) => {
      console.warn(`[db] conexão estabelecida na tentativa ${attempts} (${elapsedMs} ms no total).`)
    },
    onGiveUp: (error, attempts, elapsedMs) => {
      console.error(`[db] falha persistente ao conectar após ${attempts} tentativa(s) em ${elapsedMs} ms (${describe(error)}).`)
    },
    ...retry,
  })
}
