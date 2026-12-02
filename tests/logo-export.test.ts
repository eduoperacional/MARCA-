import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { exportLogo, type EncodeLogo, type LogoFormat, LogoExportError } from "@/lib/logo-export"

const SIZES = [1200, 960, 768, 640, 512] as const
const MAX = 2_500_000

type Call = { size: number; type: LogoFormat; quality?: number }

/**
 * Simula `canvas.toBlob`. `supports` lista os formatos que o navegador codifica de verdade; os demais
 * caem em PNG, que é o comportamento do Safari ao pedir "image/webp".
 */
function browser(supports: LogoFormat[], bytes: (call: Call) => number = () => 100_000) {
  const calls: Call[] = []
  const encode: EncodeLogo = async (size, type, quality) => {
    calls.push({ size, type, quality })
    const actual = supports.includes(type) ? type : "image/png"
    return new Blob([new Uint8Array(bytes({ size, type: actual, quality }))], { type: actual })
  }
  return { encode, calls }
}

describe("exportLogo", () => {
  test("Chrome/Firefox: usa WebP na primeira tentativa", async () => {
    const { encode, calls } = browser(["image/webp", "image/png", "image/jpeg"])
    const result = await exportLogo(encode, SIZES, MAX)
    assert.equal(result.type, "image/webp")
    assert.deepEqual(calls, [{ size: 1200, type: "image/webp", quality: 0.84 }])
  })

  test("Safari (iOS/macOS): detecta o PNG devolvido no lugar do WebP e envia PNG com transparência", async () => {
    const { encode, calls } = browser(["image/png", "image/jpeg"])
    const result = await exportLogo(encode, SIZES, MAX)
    assert.equal(result.type, "image/png")
    assert.equal(result.blob.type, "image/png")
    assert.deepEqual(calls, [
      { size: 1200, type: "image/webp", quality: 0.84 },
      { size: 1200, type: "image/png", quality: undefined },
    ])
  })

  test("Safari: PNG grande demais é reduzido de tamanho antes de abrir mão da transparência", async () => {
    const { encode, calls } = browser(["image/png", "image/jpeg"], ({ size, type }) =>
      type === "image/png" ? size * size * 3 : 50_000,
    )
    const result = await exportLogo(encode, SIZES, MAX)
    assert.equal(result.type, "image/png")
    assert.equal(calls.at(-1)?.size, 768)
    assert.ok(!calls.some((call) => call.type === "image/jpeg"))
    assert.equal(calls.filter((call) => call.type === "image/webp").length, 1)
  })

  test("usa JPEG só como último recurso, quando nem o menor PNG cabe no limite", async () => {
    const { encode } = browser(["image/png", "image/jpeg"], ({ type }) => (type === "image/png" ? MAX + 1 : 80_000))
    const result = await exportLogo(encode, SIZES, MAX)
    assert.equal(result.type, "image/jpeg")
  })

  test("WebP suportado mas grande: reduz qualidade e tamanho sem trocar de formato", async () => {
    const { encode, calls } = browser(["image/webp", "image/png", "image/jpeg"], ({ size, quality }) =>
      size === 1200 ? MAX + 1 : quality === 0.84 ? MAX + 1 : 1_000_000,
    )
    const result = await exportLogo(encode, SIZES, MAX)
    assert.equal(result.type, "image/webp")
    assert.deepEqual(calls.at(-1), { size: 960, type: "image/webp", quality: 0.72 })
    assert.ok(calls.every((call) => call.type === "image/webp"))
  })

  test("toBlob devolvendo null no WebP cai para PNG", async () => {
    const encode: EncodeLogo = async (_size, type) => (type === "image/webp" ? null : new Blob(["x"], { type }))
    assert.equal((await exportLogo(encode, SIZES, MAX)).type, "image/png")
  })

  test("falha com mensagem clara quando nenhum formato cabe no limite", async () => {
    const { encode } = browser(["image/webp"], () => MAX + 1)
    await assert.rejects(exportLogo(encode, SIZES, MAX), (error: unknown) => {
      assert.ok(error instanceof LogoExportError)
      assert.match(error.message, /muito grande/)
      return true
    })
  })
})
