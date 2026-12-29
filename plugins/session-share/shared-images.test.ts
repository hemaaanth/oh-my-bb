import { describe, expect, it } from "vitest";
import { checkedImage, imageSources, MAX_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE, sniffImage } from "./shared-images.js";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const pngDataUrl = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;

describe("shared images", () => {
  it("keeps attachment paths and inline image data, and skips remote URLs and SVG", () => {
    const sources = imageSources({
      localImagePaths: [".bb/attachments/shot.png"],
      imageUrls: [pngDataUrl, "https://tracker.example.test/pixel.png", "data:image/svg+xml;base64,PHN2Zz4="],
    });
    expect(sources).toHaveLength(2);
    expect(sources[0]).toEqual({ kind: "attachment", path: ".bb/attachments/shot.png" });
    expect(sources[1]!.kind).toBe("data");
  });

  it("keeps at most eight images per message", () => {
    expect(imageSources({ localImagePaths: Array.from({ length: 20 }, (_, index) => `a${index}.png`) })).toHaveLength(MAX_IMAGES_PER_MESSAGE);
    expect(imageSources(null)).toEqual([]);
  });

  it("knows an image by its bytes, not by its name", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBP"))).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
    expect(sniffImage(new TextEncoder().encode("SECRET=1"))).toBeNull();
  });

  it("refuses empty, oversized and non-image bytes", () => {
    expect(checkedImage(new Uint8Array())).toBeNull();
    expect(checkedImage(new TextEncoder().encode("plain text"))).toBeNull();
    const huge = new Uint8Array(MAX_IMAGE_BYTES + 1);
    huge.set(PNG);
    expect(checkedImage(huge)).toBeNull();
    expect(checkedImage(PNG)).toEqual({ bytes: PNG, mimeType: "image/png" });
  });
});
