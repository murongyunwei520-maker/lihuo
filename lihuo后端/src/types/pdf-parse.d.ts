declare module "pdf-parse" {
    export class PDFParse {
        constructor(options: { data: Uint8Array });
        getText(): Promise<{ text: string; pages: Array<{ text: string }>; total: number }>;
        destroy(): Promise<void>;
    }
}
