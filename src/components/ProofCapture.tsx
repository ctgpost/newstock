import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Camera, Check, Eraser, PenLine } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useMe } from "@/lib/me";
import { useT } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

export type ProofValue = { photoUrl: string | null; signatureUrl: string | null };

const BUCKET = "proofs";
// Signed URLs are stored on the visit row, so keep them long-lived; the
// bucket itself stays private (migration 0031).
const SIGNED_URL_SECONDS = 60 * 60 * 24 * 365;
const bucketMissing = (message: string) => /bucket not found|does not exist|not found/i.test(message);

/**
 * Optional delivery/visit proof: a camera photo plus a touch signature,
 * uploaded immediately to the private `proofs` bucket under
 * `<user-id>/<timestamp>-photo.jpg|signature.png`. Reports signed URLs via
 * onChange. If the bucket does not exist yet (pre-0031) it shows a Bengali
 * notice and leaves the values null so the parent form can still submit.
 */
export function ProofCapture({ onChange, disabled }: { onChange: (value: ProofValue) => void; disabled?: boolean }) {
  const { t } = useT();
  const { data: me } = useMe();
  const [value, setValue] = useState<ProofValue>({ photoUrl: null, signatureUrl: null });
  const [busy, setBusy] = useState<"photo" | "signature" | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [signed, setSigned] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const hasInk = useRef(false);

  useEffect(() => () => { if (photoPreview) URL.revokeObjectURL(photoPreview); }, [photoPreview]);

  function update(next: ProofValue) {
    setValue(next);
    onChange(next);
  }

  async function upload(kind: "photo" | "signature", blob: Blob, ext: string): Promise<string | null> {
    if (!me) return null;
    const path = `${me.id}/${Date.now()}-${kind}.${ext}`;
    const { error } = await supabase.storage.from(BUCKET).upload(path, blob, { ...(blob.type ? { contentType: blob.type } : {}), upsert: false });
    if (error) {
      toast.error(bucketMissing(error.message) ? t("proofBucketMissing") : `${t("proofUploadFailed")}: ${error.message}`);
      return null;
    }
    const { data, error: signError } = await supabase.storage.from(BUCKET).createSignedUrl(path, SIGNED_URL_SECONDS);
    if (signError || !data?.signedUrl) {
      toast.error(`${t("proofUploadFailed")}: ${signError?.message ?? "signed URL"}`);
      return null;
    }
    return data.signedUrl;
  }

  async function onPhoto(file: File | undefined) {
    if (!file) return;
    setPhotoPreview(URL.createObjectURL(file));
    setBusy("photo");
    const ext = file.type === "image/png" ? "png" : "jpg";
    const url = await upload("photo", file, ext);
    setBusy(null);
    if (url) { update({ ...value, photoUrl: url }); toast.success(t("proofUploaded")); }
  }

  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: ((e.clientX - rect.left) / rect.width) * e.currentTarget.width, y: ((e.clientY - rect.top) / rect.height) * e.currentTarget.height };
  }
  function drawStart(e: React.PointerEvent<HTMLCanvasElement>) {
    if (disabled) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    last.current = point(e);
  }
  function drawMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current || !last.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const p = point(e);
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(last.current.x, last.current.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last.current = p;
    hasInk.current = true;
    setSigned(false);
  }
  function clearSignature() {
    const canvas = canvasRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    hasInk.current = false;
    setSigned(false);
    if (value.signatureUrl) update({ ...value, signatureUrl: null });
  }
  async function saveSignature() {
    const canvas = canvasRef.current;
    if (!canvas || !hasInk.current) return;
    setBusy("signature");
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    const url = blob ? await upload("signature", blob, "png") : null;
    setBusy(null);
    if (url) { update({ ...value, signatureUrl: url }); setSigned(true); toast.success(t("proofUploaded")); }
  }

  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="space-y-2">
        <Label htmlFor="proof-photo">{t("proofPhoto")}</Label>
        <label className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-3 text-sm ${disabled ? "pointer-events-none opacity-50" : "hover:bg-muted"}`}>
          <Camera className="h-4 w-4" />
          {busy === "photo" ? t("proofUploading") : value.photoUrl ? <span className="inline-flex items-center gap-1 text-success"><Check className="h-4 w-4" />{t("proofUploaded")}</span> : t("takePhoto")}
          <input id="proof-photo" type="file" accept="image/*" capture="environment" className="hidden" disabled={disabled || busy !== null}
            onChange={(e) => { void onPhoto(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
        {photoPreview && <img src={photoPreview} alt={t("proofPhoto")} className="max-h-40 w-full rounded-lg border object-cover" />}
      </div>
      <div className="space-y-2">
        <Label>{t("signature")}</Label>
        <canvas ref={canvasRef} width={600} height={220} aria-label={t("signature")}
          className="h-28 w-full touch-none rounded-lg border bg-white"
          onPointerDown={drawStart} onPointerMove={drawMove}
          onPointerUp={() => { drawing.current = false; last.current = null; }}
          onPointerCancel={() => { drawing.current = false; last.current = null; }} />
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="secondary" disabled={disabled || busy !== null} onClick={saveSignature}>
            <PenLine className="mr-1 h-4 w-4" />{busy === "signature" ? t("proofUploading") : signed ? t("proofUploaded") : t("saveSignature")}
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={disabled || busy !== null} onClick={clearSignature}>
            <Eraser className="mr-1 h-4 w-4" />{t("clearSignature")}
          </Button>
        </div>
      </div>
    </div>
  );
}
