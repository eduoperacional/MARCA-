export const LOGO_UPLOAD_TYPES = ["image/webp", "image/png", "image/jpeg"] as const
export type LogoFormat = (typeof LOGO_UPLOAD_TYPES)[number]

export const LOGO_FILE_EXTENSION: Record<LogoFormat, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
}

/** Desenha o recorte no tamanho pedido e codifica no formato pedido (equivale a `canvas.toBlob`). */
export type EncodeLogo = (size: number, type: LogoFormat, quality?: number) => Promise<Blob | null>

const LOSSY_QUALITIES = [0.84, 0.72, 0.6]

export class LogoExportError extends Error {}

/**
 * Exporta o recorte priorizando WebP. Navegadores que não codificam WebP no canvas (Safari no iOS e
 * no macOS) devolvem silenciosamente um PNG ao pedir "image/webp", por isso o suporte é detectado
 * pelo `type` do blob gerado, nunca pelo user agent.
 * Ordem: WebP (com transparência) → PNG (sem perdas, com transparência) → JPEG (último recurso, sem
 * transparência). O servidor sempre normaliza o resultado para WebP antes de salvar.
 */
export async function exportLogo(
  encode: EncodeLogo,
  sizes: readonly number[],
  maxBytes: number,
): Promise<{ blob: Blob; type: LogoFormat }> {
  let webp = true
  let png = true

  for (const size of sizes) {
    if (webp) {
      for (const quality of LOSSY_QUALITIES) {
        const blob = await encode(size, "image/webp", quality)
        if (!blob || blob.type !== "image/webp") {
          webp = false
          break
        }
        if (blob.size <= maxBytes) return { blob, type: "image/webp" }
      }
      if (webp) continue
    }

    if (png) {
      const blob = await encode(size, "image/png")
      if (!blob || blob.type !== "image/png") png = false
      else if (blob.size <= maxBytes) return { blob, type: "image/png" }
    }
  }

  if (!webp) {
    for (const size of sizes) {
      for (const quality of LOSSY_QUALITIES) {
        const blob = await encode(size, "image/jpeg", quality)
        if (!blob || blob.type !== "image/jpeg") {
          throw new LogoExportError("Este navegador não conseguiu gerar a imagem recortada. Tente outro navegador.")
        }
        if (blob.size <= maxBytes) return { blob, type: "image/jpeg" }
      }
    }
  }

  throw new LogoExportError("A imagem ainda ficou muito grande após a otimização. Tente um recorte mais simples.")
}
