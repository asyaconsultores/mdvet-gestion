// Edge Function "arca": WSAA + WSFEv1 (factura electrónica ARCA)
// Secretos requeridos por unidad (SOC, DIEGO, MARIELA):
//   ARCA_CERT_<UNIDAD>  -> certificado .crt en PEM
//   ARCA_KEY_<UNIDAD>   -> clave privada .key en PEM
// La CUIT, punto de venta y ambiente (homo/prod) se leen de la tabla public.unidades.
import forge from "npm:node-forge@1.3.1";
import { createClient } from "npm:@supabase/supabase-js@2";

const URLS = {
  homo: {
    wsaa: "https://wsaahomo.afip.gov.ar/ws/services/LoginCms",
    wsfe: "https://wswhomo.afip.gov.ar/wsfev1/service.asmx",
  },
  prod: {
    wsaa: "https://wsaa.afip.gov.ar/ws/services/LoginCms",
    wsfe: "https://servicios1.afip.gov.ar/wsfev1/service.asmx",
  },
} as const;
type Amb = keyof typeof URLS;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

// ---------- utilidades XML ----------
const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`));
  return m ? m[1] : null;
};
const tagsAll = (xml: string, name: string) =>
  [...xml.matchAll(new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`, "g"))].map((m) => m[1]);
const n2 = (v: unknown) => (Math.round(Number(v || 0) * 100) / 100).toFixed(2);
const ymd = (d: string) => d.replaceAll("-", "").slice(0, 8);

async function soap(url: string, action: string, body: string) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: action },
    body,
  });
  const t = await r.text();
  if (!r.ok && !t.includes("Envelope")) throw new Error(`HTTP ${r.status} en ${url}: ${t.slice(0, 300)}`);
  const fault = tag(t, "faultstring");
  if (fault) throw new Error(`SOAP Fault: ${unescapeXml(fault)}`);
  return t;
}

// ---------- WSAA ----------
async function getTA(unidad: string, cuit: string, amb: Amb) {
  const { data: cached } = await sb
    .from("arca_tokens").select("*")
    .eq("unidad_id", unidad).eq("ambiente", amb).eq("servicio", "wsfe").maybeSingle();
  if (cached && new Date(cached.expira).getTime() - Date.now() > 10 * 60 * 1000) {
    return { token: cached.token, sign: cached.sign, cuit };
  }
  const certPem = Deno.env.get(`ARCA_CERT_${unidad}`);
  const keyPem = Deno.env.get(`ARCA_KEY_${unidad}`);
  if (!certPem || !keyPem) throw new Error(`Faltan los secretos ARCA_CERT_${unidad} / ARCA_KEY_${unidad}`);

  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  const tra = `<?xml version="1.0" encoding="UTF-8"?><loginTicketRequest version="1.0"><header>` +
    `<uniqueId>${Math.floor(now / 1000)}</uniqueId><generationTime>${iso(now - 10 * 60000)}</generationTime>` +
    `<expirationTime>${iso(now + 10 * 60000)}</expirationTime></header><service>wsfe</service></loginTicketRequest>`;

  const cert = forge.pki.certificateFromPem(certPem.replace(/\\n/g, "\n"));
  const key = forge.pki.privateKeyFromPem(keyPem.replace(/\\n/g, "\n"));
  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(tra, "utf8");
  p7.addCertificate(cert);
  p7.addSigner({
    key, certificate: cert, digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() as unknown as string },
    ],
  });
  p7.sign();
  const cms = forge.util.encode64(forge.asn1.toDer(p7.toAsn1()).getBytes());

  const env = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">` +
    `<soapenv:Header/><soapenv:Body><wsaa:loginCms><wsaa:in0>${cms}</wsaa:in0></wsaa:loginCms></soapenv:Body></soapenv:Envelope>`;
  const resp = await soap(URLS[amb].wsaa, '""', env);
  const ret = tag(resp, "loginCmsReturn");
  if (!ret) throw new Error("WSAA sin respuesta válida");
  const ta = unescapeXml(ret);
  const token = tag(ta, "token")!, sign = tag(ta, "sign")!, exp = tag(ta, "expirationTime")!;
  await sb.from("arca_tokens").upsert({ unidad_id: unidad, ambiente: amb, servicio: "wsfe", token, sign, expira: exp });
  return { token, sign, cuit };
}

// ---------- WSFEv1 ----------
const NS = "http://ar.gov.afip.dif.FEV1/";
const envFE = (op: string, inner: string) =>
  `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ar="${NS}"><soapenv:Header/>` +
  `<soapenv:Body><ar:${op}>${inner}</ar:${op}></soapenv:Body></soapenv:Envelope>`;
const authXml = (a: { token: string; sign: string; cuit: string }) =>
  `<ar:Auth><ar:Token>${a.token}</ar:Token><ar:Sign>${a.sign}</ar:Sign><ar:Cuit>${a.cuit}</ar:Cuit></ar:Auth>`;

function feErrors(xml: string) {
  const errs = tagsAll(xml, "Err").map((e) => `${tag(e, "Code")}: ${unescapeXml(tag(e, "Msg") || "")}`);
  const obs = tagsAll(xml, "Obs").map((e) => `${tag(e, "Code")}: ${unescapeXml(tag(e, "Msg") || "")}`);
  return { errs, obs };
}

async function ultimoAutorizado(amb: Amb, a: any, ptoVta: number, tipo: number) {
  const x = await soap(URLS[amb].wsfe, NS + "FECompUltimoAutorizado",
    envFE("FECompUltimoAutorizado", authXml(a) + `<ar:PtoVta>${ptoVta}</ar:PtoVta><ar:CbteTipo>${tipo}</ar:CbteTipo>`));
  const { errs } = feErrors(x);
  if (errs.length) throw new Error(errs.join(" | "));
  return Number(tag(x, "CbteNro") || 0);
}

async function emitir(cbteId: number) {
  const { data: c, error } = await sb.from("comprobantes").select("*").eq("id", cbteId).single();
  if (error || !c) throw new Error("Comprobante no encontrado");
  if (c.clase !== "venta") throw new Error("Solo se emiten comprobantes de venta");
  if (c.cae) return { ok: true, comprobante: c, mensaje: "Ya tenía CAE" };
  const { data: u } = await sb.from("unidades").select("*").eq("id", c.unidad_id).single();

  // ---- MODO PRUEBA: no llama a ARCA; numera correlativo y simula un CAE (sin validez fiscal)
  const { data: mp } = await sb.from("config").select("valor").eq("clave", "modo_prueba").maybeSingle();
  if (mp?.valor?.activo) {
    const pv = u?.pto_vta || 99;
    const { data: ult } = await sb.from("comprobantes").select("numero").eq("clase", "venta").eq("unidad_id", c.unidad_id)
      .eq("tipo_cbte", c.tipo_cbte).not("numero", "is", null).order("numero", { ascending: false }).limit(1);
    const nroP = (ult?.[0]?.numero || 0) + 1;
    const caeP = "99" + String(Date.now()).slice(-12);
    const v = new Date(c.fecha + "T12:00:00Z"); v.setUTCDate(v.getUTCDate() + 10);
    const { data: upd, error: e3 } = await sb.from("comprobantes").update({
      numero: nroP, pto_vta: pv, cae: caeP, cae_vto: v.toISOString().slice(0, 10), estado: "emitido",
      arca_resp: { resultado: "A", ambiente: "prueba", errores: [], observaciones: ["Modo prueba: CAE simulado, sin validez fiscal"] },
    }).eq("id", c.id).select().single();
    if (e3) throw new Error(e3.message);
    return { ok: true, comprobante: upd, observaciones: [] };
  }

  if (!u?.cuit || !u?.pto_vta) throw new Error(`Configurar CUIT y punto de venta de ${c.unidad_id}`);
  const amb = (u.arca_ambiente || "homo") as Amb;
  const a = await getTA(u.id, String(u.cuit).replace(/\D/g, ""), amb);
  const nro = (await ultimoAutorizado(amb, a, u.pto_vta, c.tipo_cbte)) + 1;

  const esC = [11, 12, 13].includes(c.tipo_cbte);
  const ivas: [number, number, number][] = [];
  if (!esC) {
    if (Number(c.neto21)) ivas.push([5, c.neto21, c.iva21]);
    if (Number(c.neto105)) ivas.push([4, c.neto105, c.iva105]);
    if (Number(c.neto27)) ivas.push([6, c.neto27, c.iva27]);
    if (Number(c.neto5)) ivas.push([8, c.neto5, c.iva5]);
    if (Number(c.neto25)) ivas.push([9, c.neto25, c.iva25]);
    if (Number(c.neto0)) ivas.push([3, c.neto0, 0]);
  }
  const N = (k: string) => Number(c[k] || 0);
  const neto = esC ? Number(c.total) : N("neto21") + N("neto105") + N("neto27") + N("neto5") + N("neto25") + N("neto0");
  const impIva = esC ? 0 : N("iva21") + N("iva105") + N("iva27") + N("iva5") + N("iva25");
  const totConc = esC ? 0 : Number(c.no_gravado || 0);
  const opEx = esC ? 0 : Number(c.exento || 0);
  const total = Number(n2(neto + impIva + totConc + opEx));
  if (Math.abs(total - Number(c.total)) > 0.02) throw new Error(`Total inconsistente (${total} vs ${c.total})`);

  const fch = ymd(c.fecha);
  const serv = c.concepto !== 1
    ? `<ar:FchServDesde>${fch}</ar:FchServDesde><ar:FchServHasta>${fch}</ar:FchServHasta><ar:FchVtoPago>${fch}</ar:FchVtoPago>`
    : "";
  let asoc = "";
  if (c.cbte_asoc_id) {
    const { data: o } = await sb.from("comprobantes").select("tipo_cbte,pto_vta,numero,fecha").eq("id", c.cbte_asoc_id).single();
    if (o) {
      asoc = `<ar:CbtesAsoc><ar:CbteAsoc><ar:Tipo>${o.tipo_cbte}</ar:Tipo><ar:PtoVta>${o.pto_vta}</ar:PtoVta>` +
        `<ar:Nro>${o.numero}</ar:Nro><ar:Cuit>${a.cuit}</ar:Cuit><ar:CbteFch>${ymd(o.fecha)}</ar:CbteFch></ar:CbteAsoc></ar:CbtesAsoc>`;
    }
  }
  const ivaXml = ivas.length
    ? `<ar:Iva>${ivas.map(([id, b, i]) => `<ar:AlicIva><ar:Id>${id}</ar:Id><ar:BaseImp>${n2(b)}</ar:BaseImp><ar:Importe>${n2(i)}</ar:Importe></ar:AlicIva>`).join("")}</ar:Iva>`
    : "";
  const det = `<ar:FECAEDetRequest><ar:Concepto>${c.concepto || 1}</ar:Concepto>` +
    `<ar:DocTipo>${c.doc_tipo ?? 99}</ar:DocTipo><ar:DocNro>${String(c.doc_nro ?? "0").replace(/\D/g, "") || 0}</ar:DocNro>` +
    `<ar:CbteDesde>${nro}</ar:CbteDesde><ar:CbteHasta>${nro}</ar:CbteHasta><ar:CbteFch>${fch}</ar:CbteFch>` +
    `<ar:ImpTotal>${n2(total)}</ar:ImpTotal><ar:ImpTotConc>${n2(totConc)}</ar:ImpTotConc><ar:ImpNeto>${n2(neto)}</ar:ImpNeto>` +
    `<ar:ImpOpEx>${n2(opEx)}</ar:ImpOpEx><ar:ImpTrib>0.00</ar:ImpTrib><ar:ImpIVA>${n2(impIva)}</ar:ImpIVA>` +
    serv + `<ar:MonId>PES</ar:MonId><ar:MonCotiz>1</ar:MonCotiz>` +
    `<ar:CondicionIVAReceptorId>${c.cond_iva_receptor ?? 5}</ar:CondicionIVAReceptorId>` +
    asoc + ivaXml + `</ar:FECAEDetRequest>`;
  const body = authXml(a) + `<ar:FeCAEReq><ar:FeCabReq><ar:CantReg>1</ar:CantReg><ar:PtoVta>${u.pto_vta}</ar:PtoVta>` +
    `<ar:CbteTipo>${c.tipo_cbte}</ar:CbteTipo></ar:FeCabReq><ar:FeDetReq>${det}</ar:FeDetReq></ar:FeCAEReq>`;

  const x = await soap(URLS[amb].wsfe, NS + "FECAESolicitar", envFE("FECAESolicitar", body));
  const resultado = tag(x, "Resultado");
  const cae = tag(x, "CAE");
  const caeVto = tag(x, "CAEFchVto");
  const { errs, obs } = feErrors(x);
  const arca_resp = { resultado, errores: errs, observaciones: obs, ambiente: amb, cuit: a.cuit };
  if (resultado === "A" && cae && cae.trim()) {
    const v = caeVto!;
    const { data: upd, error: e2 } = await sb.from("comprobantes").update({
      numero: nro, pto_vta: u.pto_vta, cae, cae_vto: `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`,
      estado: "emitido", arca_resp,
    }).eq("id", c.id).select().single();
    if (e2) throw new Error("CAE obtenido (" + cae + ") pero no se pudo guardar: " + e2.message);
    return { ok: true, comprobante: upd, observaciones: obs };
  }
  await sb.from("comprobantes").update({ estado: "error", arca_resp }).eq("id", c.id);
  return { ok: false, errores: errs, observaciones: obs };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const p = await req.json();
    // FEDummy es público (sirve para probar conectividad)
    if (p.action === "dummy") {
      const amb = (p.ambiente || "homo") as Amb;
      const x = await soap(URLS[amb].wsfe, NS + "FEDummy", envFE("FEDummy", ""));
      let wsaa = "";
      try { const r = await fetch(URLS[amb].wsaa + "?wsdl"); wsaa = `HTTP ${r.status}`; await r.body?.cancel(); }
      catch (e) { wsaa = "ERROR " + String((e as Error).message || e); }
      return json({ ok: true, app: tag(x, "AppServer"), db: tag(x, "DbServer"), auth: tag(x, "AuthServer"), wsaa });
    }
    // Autorización: el usuario debe ser admin o mostrador
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: ud } = await sb.auth.getUser(jwt);
    if (!ud?.user) return json({ ok: false, error: "No autenticado" }, 401);
    const { data: perf } = await sb.from("perfiles").select("rol").eq("user_id", ud.user.id).maybeSingle();
    if (!perf || !["admin", "mostrador"].includes(perf.rol)) return json({ ok: false, error: "Sin permiso" }, 403);

    if (p.action === "ultimo") {
      const { data: u } = await sb.from("unidades").select("*").eq("id", p.unidad_id).single();
      const amb = (u.arca_ambiente || "homo") as Amb;
      const a = await getTA(u.id, String(u.cuit).replace(/\D/g, ""), amb);
      return json({ ok: true, ultimo: await ultimoAutorizado(amb, a, u.pto_vta, Number(p.tipo_cbte)) });
    }
    if (p.action === "emitir") return json(await emitir(Number(p.comprobante_id)));
    return json({ ok: false, error: "Acción desconocida" }, 400);
  } catch (e) {
    return json({ ok: false, error: String((e as Error).message || e) }, 200);
  }
});
