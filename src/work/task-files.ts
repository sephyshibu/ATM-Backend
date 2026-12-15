// Checks a file attached to a task by its content, not its name or the browser's word for it. Accepted: PDF, Word,
// Excel, PowerPoint (without macros), CSV and plain text, PNG and JPEG images. Refused: anything that can run code
// (macros, PDF scripts), web pages, SVG, archives and programs. The name's extension must match the content.

import { extOf, mb } from "../knowledge/file-check"

export type TaskFileType = "pdf" | "docx" | "xlsx" | "pptx" | "csv" | "txt" | "png" | "jpg"

export const TASK_FILE_TYPES: Record<TaskFileType, { label: string; contentType: string; ext: string; also?: string[] }> = {
  pdf: { label: "PDF", contentType: "application/pdf", ext: "pdf" },
  docx: { label: "Word", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" },
  xlsx: { label: "Excel", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" },
  pptx: { label: "PowerPoint", contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: "pptx" },
  csv: { label: "CSV", contentType: "text/csv; charset=utf-8", ext: "csv" },
  txt: { label: "Text", contentType: "text/plain; charset=utf-8", ext: "txt" },
  png: { label: "PNG image", contentType: "image/png", ext: "png" },
  jpg: { label: "JPEG image", contentType: "image/jpeg", ext: "jpg", also: ["jpeg"] },
}

/** What the browser may offer in the file picker. */
export const TASK_FILE_EXTS = Object.values(TASK_FILE_TYPES).flatMap((t) => [t.ext, ...(t.also ?? [])])

const PDF = Buffer.from("%PDF-")
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPG = Buffer.from([0xff, 0xd8, 0xff])

function sniff(buf: Buffer): TaskFileType | "zip" | "binary" | "markup" {
  if (buf.subarray(0, 1024).indexOf(PDF) !== -1) return "pdf"
  if (buf.subarray(0, 8).equals(PNG)) return "png"
  if (buf.subarray(0, 3).equals(JPG)) return "jpg"
  if (buf.subarray(0, 4).equals(ZIP)) {
    if (buf.indexOf("word/document.xml") !== -1) return "docx"
    if (buf.indexOf("xl/workbook.xml") !== -1) return "xlsx"
    if (buf.indexOf("ppt/presentation.xml") !== -1) return "pptx"
    return "zip"
  }
  if (buf.includes(0)) return "binary"
  const head = buf.subarray(0, 1024).toString("utf8").trimStart().toLowerCase()
  if (head.startsWith("<") && /<(!doctype|html|head|body|svg|script|\?xml)/.test(head)) return "markup"
  return "txt"
}

export function checkTaskFile(buf: Buffer, fileName: string, maxBytes: number): { type: TaskFileType } | { error: string } {
  if (!buf.length) return { error: "The file is empty." }
  if (buf.length > maxBytes) return { error: `The file is ${mb(buf.length)}; the limit is ${mb(maxBytes)}.` }
  const ext = extOf(fileName)
  if (["docm", "dotm", "xlsm", "xltm", "xlsb", "pptm", "potm", "ppsm"].includes(ext)) return { error: "Files with macros aren't accepted. Save it without macros (.docx, .xlsx, .pptx) or as PDF." }
  let type = sniff(buf)
  if (type === "zip") return { error: "ZIP files aren't accepted. Attach the files themselves." }
  if (type === "binary") return { error: "Only PDF, Word, Excel, PowerPoint, CSV, text, PNG and JPEG files can be attached." }
  if (type === "markup") return { error: "Web pages, SVG and XML files aren't accepted. Attach a PDF or an image instead." }
  if (type === "txt" && ext === "csv") type = "csv"
  const def = TASK_FILE_TYPES[type]
  if (ext !== def.ext && !(def.also ?? []).includes(ext)) return { error: `The file is named .${ext || "(no extension)"} but it's really a ${def.label} file. Rename it or export it again.` }
  if (["docx", "xlsx", "pptx"].includes(type) && (buf.indexOf("vbaProject.bin") !== -1 || buf.indexOf("macroEnabled") !== -1)) return { error: "This file contains macros, which aren't accepted. Save it without macros, or as PDF." }
  if (type === "pdf") {
    if (!buf.subarray(Math.max(0, buf.length - 2048)).includes("%%EOF")) return { error: "This PDF is incomplete or damaged. Export it again and attach that." }
    if (/\/(JavaScript|JS|Launch)\b/.test(buf.toString("latin1"))) return { error: "This PDF contains scripts or launch actions, which aren't accepted. Print it to a new PDF (Print → Save as PDF) and attach that." }
  }
  return { type }
}
