import { NextRequest, NextResponse } from "next/server";
import { getTenantSupabaseFromAuth } from "@/lib/supabase/tenant-api";
import { membreteA4 } from "@/lib/documentos/membrete";

/**
 * GET /api/clientes/[id]/estado-cuenta/detalle?ids=cxc1,cxc2&auto=1
 * Documento A4: ventas pendientes del cliente con sus productos. NO fiscal.
 * Sin ids = todas las pendientes/parciales (no anuladas ni pagadas).
 */
function esc(v: unknown): string {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function fmtGs(n: unknown) {
  return "Gs. " + (Math.round(Number(n) || 0)).toLocaleString("es-PY");
}
function fmtFecha(iso: unknown): string {
  if (!iso) return "—";
  const s = String(iso).slice(0, 10);
  const [y, m, d] = s.split("-");
  return d && m && y ? `${d}/${m}/${y}` : s;
}
function fmtCant(n: unknown) {
  return (Number(n) || 0).toLocaleString("es-PY", { maximumFractionDigits: 3 });
}

export async function GET(request: NextRequest, ctxParams: { params: Promise<{ id: string }> }) {
  const { id } = await ctxParams.params;
  const sp = new URL(request.url).searchParams;
  const auto = sp.get("auto") !== "0";
  const incluirPagadas = sp.get("pagadas") === "1";
  const conProductos = sp.get("productos") !== "0";
  const ids = (sp.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const ctx = await getTenantSupabaseFromAuth(request);
  if (!ctx) return new NextResponse("No autorizado", { status: 401 });
  const empresaId = ctx.auth.empresa_id;
  const hoy = new Date().toISOString().slice(0, 10);

  const cq = await ctx.supabase
    .from("clientes")
    .select("id, empresa, nombre_contacto, nombre, ruc, documento, telefono, direccion")
    .eq("empresa_id", empresaId).eq("id", id).maybeSingle();
  if (cq.error || !cq.data) return new NextResponse("Cliente no encontrado", { status: 404 });
  const c = cq.data as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const cliente = {
    nombre: s(c.empresa) || s(c.nombre_contacto) || s(c.nombre) || "Cliente",
    ruc: s(c.ruc) || s(c.documento) || null,
    telefono: s(c.telefono) || null,
    direccion: s(c.direccion) || null,
  };

  let q = ctx.supabase
    .from("cuentas_por_cobrar")
    .select("id, venta_id, numero_venta, fecha_emision, fecha_vencimiento, total, saldo, estado")
    .eq("empresa_id", empresaId).eq("cliente_id", id)
    .order("fecha_emision", { ascending: true });
  if (incluirPagadas) q = q.neq("estado", "anulado");
  else q = q.in("estado", ["pendiente", "parcial", "vencido"]).gt("saldo", 0.001);
  if (ids.length > 0) q = q.in("id", ids);
  const cxcQ = await q;
  const cuentas = (cxcQ.data ?? []) as Record<string, unknown>[];

  const ventaIds = cuentas.map((r) => String(r.venta_id));
  const itemsPorVenta = new Map<string, Record<string, unknown>[]>();
  if (conProductos && ventaIds.length > 0) {
    const iq = await ctx.supabase
      .from("ventas_items")
      .select("venta_id, producto_nombre, sku, cantidad, presentacion_nombre, precio_venta, total_linea, created_at")
      .eq("empresa_id", empresaId).in("venta_id", ventaIds)
      .order("created_at", { ascending: true });
    for (const it of (iq.data ?? []) as Record<string, unknown>[]) {
      const k = String(it.venta_id);
      const arr = itemsPorVenta.get(k) ?? [];
      arr.push(it);
      itemsPorVenta.set(k, arr);
    }
  }

  let nombreEmpresa: string | null = null;
  try {
    const eq = await ctx.supabase.from("empresas").select("nombre_empresa").eq("id", empresaId).maybeSingle();
    nombreEmpresa = (eq.data as { nombre_empresa?: string } | null)?.nombre_empresa ?? null;
  } catch { /* fallback */ }
  const negocio = (process.env.NEURA_CLIENT_NAME ?? "").trim() || (nombreEmpresa ?? "").trim() || "Ferretodo";

  const ESTADO_LBL: Record<string, string> = { pendiente: "Pendiente", parcial: "Parcial", pagado: "Pagado", vencido: "Vencido" };
  const estadoDe = (r: Record<string, unknown>) => {
    const venc = r.fecha_vencimiento ? String(r.fecha_vencimiento).slice(0, 10) : null;
    const vig = r.estado === "pendiente" || r.estado === "parcial";
    if (vig && venc != null && venc < hoy) return "Vencido";
    return ESTADO_LBL[String(r.estado)] ?? String(r.estado ?? "");
  };
  let totalGeneral = 0, totalOriginal = 0, totalCobrado = 0;
  for (const r of cuentas) {
    const t = Number(r.total) || 0, sd = Number(r.saldo) || 0;
    totalOriginal += t; totalCobrado += t - sd; totalGeneral += sd;
  }
  const resumenFilas = cuentas.map((r) => {
    const t = Number(r.total) || 0, sd = Number(r.saldo) || 0;
    return `<tr><td>${esc(r.numero_venta ?? "—")}</td><td>${fmtFecha(r.fecha_emision)}</td><td>${fmtFecha(r.fecha_vencimiento)}</td><td class="r">${fmtGs(t)}</td><td class="r">${fmtGs(t - sd)}</td><td class="r">${fmtGs(sd)}</td><td>${esc(estadoDe(r))}</td></tr>`;
  }).join("");
  const resumenTabla = cuentas.length > 0 ? `
  <table style="margin-top:16px">
    <thead><tr><th>Venta / Factura</th><th>Emisión</th><th>Vencimiento</th><th class="r">Monto original</th><th class="r">Cobrado</th><th class="r">Saldo</th><th>Estado</th></tr></thead>
    <tbody>${resumenFilas}
    <tr style="font-weight:800"><td colspan="3">Totales</td><td class="r">${fmtGs(totalOriginal)}</td><td class="r">${fmtGs(totalCobrado)}</td><td class="r">${fmtGs(totalOriginal - totalCobrado)}</td><td></td></tr></tbody>
  </table>` : "";
  const bloques = !conProductos ? "" : cuentas.map((r) => {
    const saldo = Number(r.saldo) || 0;
    const items = itemsPorVenta.get(String(r.venta_id)) ?? [];
    const filas = items.map((it) => `
      <tr>
        <td class="r">${fmtCant(it.cantidad)}</td>
        <td>${esc(it.producto_nombre)}${it.presentacion_nombre ? ` <span class="mut">(${esc(it.presentacion_nombre)})</span>` : ""}</td>
        <td class="r">${fmtGs(it.precio_venta)}</td>
        <td class="r">${fmtGs(it.total_linea)}</td>
      </tr>`).join("");
    return `
    <div class="venta">
      <div class="vhead">
        <span><b>${esc(r.numero_venta ?? "—")}</b> · Emisión ${fmtFecha(r.fecha_emision)} · Vence ${fmtFecha(r.fecha_vencimiento)}</span>
        <span>Total ${fmtGs(r.total)} · Cobrado ${fmtGs((Number(r.total) || 0) - saldo)} · ${esc(estadoDe(r))}</span>
      </div>
      <table>
        <thead><tr><th class="r" style="width:60px">Cant.</th><th>Descripción</th><th class="r">Precio unit.</th><th class="r">Subtotal</th></tr></thead>
        <tbody>${filas || `<tr><td colspan="4" style="text-align:center">Sin detalle de productos</td></tr>`}</tbody>
      </table>
      <div class="saldo">Saldo: ${fmtGs(saldo)}</div>
    </div>`;
  }).join("");

  const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Detalle de ventas pendientes — ${esc(cliente.nombre)}</title>
<style>
  *{box-sizing:border-box} html,body{margin:0;padding:0}
  body{font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#1f2937;background:#f3f4f6}
  .page{width:210mm;min-height:297mm;margin:0 auto;background:#fff;padding:16mm 14mm}
  .head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:3px solid #4FAEB2;padding-bottom:12px}
  .negocio{font-size:21px;font-weight:800} .tag{color:#6b7280;font-size:11px;text-transform:uppercase;letter-spacing:.08em;margin-top:2px}
  .meta{text-align:right;font-size:12px}
  .box{margin-top:14px;border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px}
  .box h3{margin:0 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280}
  .venta{margin-top:16px;break-inside:avoid}
  .vhead{display:flex;justify-content:space-between;background:#eef7f7;padding:6px 8px;font-size:12px;border-radius:4px}
  table{width:100%;border-collapse:collapse;margin-top:4px;font-size:12px}
  thead th{background:#4FAEB2;color:#fff;text-align:left;padding:5px 8px;font-size:10px;text-transform:uppercase}
  thead th.r{text-align:right} tbody td{padding:5px 8px;border-bottom:1px solid #eef2f4} td.r{text-align:right}
  .mut{color:#6b7280}
  .saldo{text-align:right;font-weight:700;font-size:13px;margin-top:4px}
  .tot{margin-top:18px;text-align:right;font-size:15px;font-weight:800;border-top:2px solid #4FAEB2;padding-top:8px}
  .legal{margin-top:22px;padding-top:10px;border-top:1px dashed #d1d5db;font-size:10px;color:#6b7280;text-align:center}
  .toolbar{position:sticky;top:0;background:#111827;padding:10px;text-align:center}
  .toolbar button{background:#4FAEB2;color:#fff;border:0;padding:8px 16px;border-radius:6px;font-size:14px;cursor:pointer}
  @media print{
    body{background:#fff}.toolbar{display:none}
    .page{width:auto;min-height:auto;margin:0;padding:10mm}
    @page{size:A4 portrait;margin:10mm}
  }
</style></head><body>
<div class="toolbar"><button onclick="window.print()">Imprimir / Guardar PDF</button></div>
<div class="page">
  ${membreteA4()}
  <div class="head">
    <div><div class="negocio">DETALLE DE VENTAS PENDIENTES</div><div class="tag">${esc(negocio)}</div></div>
    <div class="meta">Emitido: ${fmtFecha(hoy)}</div>
  </div>
  <div class="box">
    <h3>Cliente</h3>
    <p style="margin:2px 0;font-weight:600">${esc(cliente.nombre)}</p>
    ${cliente.ruc ? `<p style="margin:2px 0;font-size:12px">RUC/CI: ${esc(cliente.ruc)}</p>` : ""}
    ${cliente.telefono ? `<p style="margin:2px 0;font-size:12px">Tel: ${esc(cliente.telefono)}</p>` : ""}
    ${cliente.direccion ? `<p style="margin:2px 0;font-size:12px">${esc(cliente.direccion)}</p>` : ""}
  </div>
  ${resumenTabla}
  ${bloques || (cuentas.length === 0 ? `<p style="text-align:center;margin-top:20px">Sin ventas pendientes</p>` : "")}
  <p class="tot">Total general pendiente (${cuentas.length} venta${cuentas.length === 1 ? "" : "s"}): ${fmtGs(totalGeneral)}</p>
  <div class="legal">Detalle emitido para control interno/comercial. Documento no fiscal.</div>
</div>
<script>try{ if (${auto ? "true" : "false"}) window.print(); }catch(e){}</script>
</body></html>`;

  return new NextResponse(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}
