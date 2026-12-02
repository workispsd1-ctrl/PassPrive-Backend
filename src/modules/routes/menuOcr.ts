import { Router, Request, Response } from "express";
import { z } from "zod";
import { extractMenuFromSources } from "../services/menuOcrService";

const router = Router();

const ExtractMenuSchema = z.object({
  restaurant_id: z.string().uuid().optional(),
  image_urls: z.array(z.string().url()).max(15).optional().default([]),
  files: z
    .array(
      z.object({
        name: z.string().optional(),
        type: z.string().optional(),
        data: z.string().min(1),
      })
    )
    .max(15)
    .optional()
    .default([]),
});

/**
 * POST /api/menu-ocr/extract
 * Reads menu photos or PDFs via OpenAI Vision OCR and returns Partner-compatible menu_json sections.
 */
router.post("/extract", async (req: Request, res: Response) => {
  try {
    const parsed = ExtractMenuSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        ok: false,
        error: "Invalid OCR request payload",
        details: parsed.error.flatten(),
      });
    }

    const { image_urls, files } = parsed.data;
    if (image_urls.length === 0 && files.length === 0) {
      return res.status(400).json({
        ok: false,
        error: "Provide at least one menu image URL or file to scan.",
      });
    }

    const result = await extractMenuFromSources({ image_urls, files });

    if (result.sections.length === 0) {
      return res.status(422).json({
        ok: false,
        error: result.errors[0] || "Could not extract any menu items from the provided images.",
        ...result,
      });
    }

    return res.json({
      ok: true,
      sections: result.sections,
      pages_processed: result.pages_processed,
      pages_failed: result.pages_failed,
      errors: result.errors,
    });
  } catch (err: any) {
    console.error("[menu-ocr] Extract error:", err);
    return res.status(500).json({
      ok: false,
      error: err?.message || "Failed to extract menu items via OCR",
    });
  }
});

export default router;
