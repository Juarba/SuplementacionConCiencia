'use server'

import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { sql } from '@/lib/db'
import { requireSession } from '@/lib/auth'
import { COOKIE, crearToken } from '@/lib/session'
import { ahoraLocal, hoyLocal } from '@/lib/format'
import { getConfig, getMovimientosStock, resumenCaja } from '@/lib/queries'
import { anularVenta, crearVenta, ErrorUsuario, moverStock, type NuevaVenta } from '@/lib/ventas'
import * as TN from '@/lib/tiendanube'
import * as ARCA from '@/lib/arca'
import { cuitValido, nombreCbte, numeroCbte, type Receptor } from '@/lib/arca-datos'
import type { Producto, Resultado } from '@/lib/types'

const n = (v: unknown) => (v === '' || v == null || isNaN(Number(v)) ? 0 : Number(v))
const nOrNull = (v: unknown) => (v === '' || v == null || isNaN(Number(v)) ? null : Number(v))
const txt = (v: unknown) => (v == null || v === '' ? null : String(v))

/** Envuelve cada acción: exige sesión, captura errores y refresca los datos de la pantalla */
async function accion<T>(fn: () => Promise<T>, mensaje?: string): Promise<Resultado<T>> {
  await requireSession()
  try {
    const data = await fn()
    revalidatePath('/', 'layout')
    return { ok: true, data, mensaje }
  } catch (e) {
    if (!(e instanceof ErrorUsuario)) console.error(e)
    return { ok: false, error: e instanceof ErrorUsuario ? e.message : 'Error inesperado: ' + (e as Error).message }
  }
}

// ---------- sesión ----------
async function getPasswordActual(): Promise<string> {
  // Primero chequea la DB (si el usuario cambió la contraseña desde la app)
  // Si no hay nada en la DB, usa el env var
  try {
    const [row] = await sql<{ valor: string }[]>`select valor from config where clave = 'app_password' and valor != ''`
    if (row?.valor) return row.valor
  } catch { /* si la DB falla, cae al env var */ }
  return process.env.APP_PASSWORD || ''
}

export async function login(_: unknown, form: FormData) {
  const pass = String(form.get('password') || '')
  // Login rápido: usa el env var directamente.
  // Si el usuario cambió la contraseña desde la app, se guarda también en SESSION_SECRET no; en DB sí.
  // Verificamos DB solo si APP_PASSWORD no coincide (segundo intento con contraseña cambiada)
  const envPass = process.env.APP_PASSWORD || ''
  const coincideEnv = envPass && pass === envPass
  if (!coincideEnv) {
    // Puede que hayan cambiado la contraseña desde la app — verificar en DB
    const dbPass = await getPasswordActual()
    if (!dbPass || pass !== dbPass) {
      await new Promise(r => setTimeout(r, 800)) // frena fuerza bruta
      return { error: 'Contraseña incorrecta' }
    }
  }
  const { token, expira } = await crearToken()
  ;(await cookies()).set(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', expires: expira, path: '/' })
  redirect('/')
}

export async function cambiarPassword(d: { actual: string; nueva: string; confirmar: string }) {
  return accion(async () => {
    const esperada = await getPasswordActual()
    if (!esperada || d.actual !== esperada) throw new ErrorUsuario('Contraseña actual incorrecta')
    if (!d.nueva || d.nueva.length < 6) throw new ErrorUsuario('La nueva contraseña debe tener al menos 6 caracteres')
    if (d.nueva !== d.confirmar) throw new ErrorUsuario('Las contraseñas no coinciden')
    await sql`insert into config (clave, valor) values ('app_password', ${d.nueva}) on conflict (clave) do update set valor = excluded.valor`
  }, 'Contraseña actualizada')
}

export async function logout() {
  ;(await cookies()).delete(COOKIE)
  redirect('/login')
}

// ---------- ventas ----------
export async function registrarVenta(v: NuevaVenta & { facturar?: boolean }) {
  return accion(async () => {
    const r = await crearVenta({ ...v, origen: 'local', tn_order_id: null })
    const errorTN = await TN.autoPublicar(r.productos)
    // La venta ya quedó guardada: si falla la factura se avisa y se puede facturar después desde Ventas
    let factura: { id: number; nombre: string } | null = null, errorFactura: string | null = null
    if (v.facturar) {
      try {
        const c = await ARCA.facturarVenta(r.id)
        factura = { id: c.id, nombre: `${nombreCbte(c.tipo)} ${numeroCbte(c.punto_venta, c.numero)}` }
      } catch (e) { errorFactura = (e as Error).message }
    }
    return { ...r, factura, errorFactura, errorTN }
  })
}

export async function anular(id: number) {
  return accion(async () => {
    // Si la venta tiene factura, primero se anula en ARCA con una nota de crédito (si ARCA la rechaza, la venta no se anula)
    const nc = await ARCA.notaCreditoVenta(id)
    const r = await anularVenta(id)
    await TN.autoPublicar(r.productos)
    return nc ? { id: nc.id } : null
  }, 'Venta anulada')
}

// ---------- productos ----------
export type ProductoForm = {
  id?: number; marca: string; nombre: string; sku?: string; costo: number | string; precio: number | string
  precio_revendedor?: number | string | null; stock?: number | string; stock_minimo: number | string; stock_ideal: number | string; activo?: boolean
}

export async function guardarProducto(p: ProductoForm) {
  return accion(async () => {
    if (!p.nombre?.trim()) throw new ErrorUsuario('Falta el nombre')
    const datos = {
      marca: (p.marca || '').trim(), nombre: p.nombre.trim(), sku: txt(p.sku), costo: n(p.costo), precio: n(p.precio),
      precio_revendedor: nOrNull(p.precio_revendedor), stock_minimo: n(p.stock_minimo), stock_ideal: n(p.stock_ideal), activo: p.activo !== false,
    }
    if (p.id) {
      await sql`update productos set ${sql(datos)} where id = ${p.id}`
      return p.id
    }
    return sql.begin(async tx => {
      const [{ id }] = await tx<{ id: number }[]>`insert into productos ${sql(datos)} returning id`
      await moverStock(tx, id, n(p.stock), 'Stock inicial')
      return id
    })
  }, 'Producto guardado')
}

export async function eliminarProducto(id: number) {
  return accion(async () => {
    const [{ c }] = await sql<{ c: number }[]>`select count(*)::int c from venta_items where producto_id = ${id}`
    if (c) { await sql`update productos set activo = false where id = ${id}`; return 'Tiene ventas: quedó desactivado' }
    await sql`delete from productos where id = ${id}`
    return 'Producto eliminado'
  })
}

export async function movimientoStock(id: number, d: { tipo: 'ingreso' | 'ajuste'; cantidad: number | string; costo?: number | string; nota?: string; registrar_gasto?: boolean; medio_pago?: string }) {
  return accion(async () => {
    await sql.begin(async tx => {
      const [p] = await tx<Producto[]>`select * from productos where id = ${id} for update`
      if (!p) throw new ErrorUsuario('Producto no encontrado')
      if (d.tipo === 'ajuste') return moverStock(tx, id, n(d.cantidad) - p.stock, 'Ajuste de inventario', txt(d.nota))
      const cant = n(d.cantidad)
      if (!cant) throw new ErrorUsuario('Indicá la cantidad')
      await moverStock(tx, id, cant, 'Ingreso de mercadería', txt(d.nota))
      const costo = nOrNull(d.costo) ?? p.costo
      if (nOrNull(d.costo) != null) await tx`update productos set costo = ${costo} where id = ${id}`
      if (d.registrar_gasto && costo)
        await tx`insert into gastos (fecha, categoria, descripcion, monto, medio_pago)
          values (${hoyLocal()}, 'Mercadería', ${`${cant} × ${p.marca} ${p.nombre}`.trim()}, ${cant * costo}, ${d.medio_pago || 'Transferencia'})`
    })
    await TN.autoPublicar([id])
  }, 'Stock actualizado')
}

export async function verMovimientosStock(id: number) {
  await requireSession()
  return getMovimientosStock(id)
}

export async function actualizarPrecios(d: { marca: string; porc_costo: number | string; porc_precio: number | string; porc_revendedor: number | string; redondeo: number | string }) {
  return accion(async () => {
    const pc = 1 + n(d.porc_costo) / 100, pp = 1 + n(d.porc_precio) / 100, pr = 1 + n(d.porc_revendedor) / 100
    const red = n(d.redondeo) || 1
    const filtro = d.marca ? sql`where marca = ${d.marca}` : sql``
    const r = await sql`update productos set
        costo = round(costo * ${pc}),
        precio = round(precio * ${pp} / ${red}) * ${red},
        precio_revendedor = case when precio_revendedor is null then null else round(precio_revendedor * ${pr} / ${red}) * ${red} end
      ${filtro}`
    return r.count
  })
}

// ---------- clientes y cuenta corriente ----------
export type ClienteForm = {
  id?: number; nombre: string; telefono?: string; direccion?: string; tipo: string; descuento?: number | string | null; notas?: string
  doc_tipo?: number | string | null; doc_nro?: string | null; condicion_iva?: number | string | null
}

export async function guardarCliente(c: ClienteForm) {
  return accion(async () => {
    if (!c.nombre?.trim()) throw new ErrorUsuario('Falta el nombre')
    const datos = {
      nombre: c.nombre.trim(), telefono: txt(c.telefono), direccion: txt(c.direccion),
      tipo: c.tipo === 'revendedor' ? 'revendedor' : 'cliente', descuento: nOrNull(c.descuento), notas: txt(c.notas),
      doc_tipo: nOrNull(c.doc_tipo), doc_nro: txt(c.doc_nro?.replace(/\D/g, '')), condicion_iva: nOrNull(c.condicion_iva),
    }
    if (datos.doc_tipo && [80, 86].includes(datos.doc_tipo) && !cuitValido(datos.doc_nro || '')) throw new ErrorUsuario('El CUIT/CUIL no es válido')
    if (c.id) { await sql`update clientes set ${sql(datos)} where id = ${c.id}`; return c.id }
    const [{ id }] = await sql<{ id: number }[]>`insert into clientes ${sql(datos)} returning id`
    return id
  }, 'Cliente guardado')
}

export async function eliminarCliente(id: number) {
  return accion(async () => {
    const [{ c }] = await sql<{ c: number }[]>`select (select count(*) from ventas where cliente_id = ${id}) + (select count(*) from cc_movimientos where cliente_id = ${id}) c`
    if (Number(c)) throw new ErrorUsuario('El cliente tiene ventas o movimientos; no se puede borrar')
    await sql`delete from clientes where id = ${id}`
  }, 'Cliente eliminado')
}

export async function registrarMovimiento(clienteId: number, d: { tipo: 'cargo' | 'pago'; monto: number | string; fecha?: string; descripcion?: string; medio_pago?: string }) {
  return accion(async () => {
    if (!['cargo', 'pago'].includes(d.tipo) || !n(d.monto)) throw new ErrorUsuario('Indicá el monto')
    await sql`insert into cc_movimientos (cliente_id, fecha, tipo, monto, descripcion, medio_pago)
      values (${clienteId}, ${d.fecha?.replace('T', ' ') || ahoraLocal()}, ${d.tipo}, ${n(d.monto)},
        ${txt(d.descripcion) || (d.tipo === 'pago' ? 'Pago' : 'Cargo manual')}, ${d.tipo === 'pago' ? d.medio_pago || 'Efectivo' : null})`
  }, 'Movimiento registrado')
}

export async function borrarMovimiento(id: number) {
  return accion(async () => {
    const [m] = await sql<{ venta_id: number | null }[]>`select venta_id from cc_movimientos where id = ${id}`
    if (m?.venta_id) throw new ErrorUsuario('Ese cargo viene de una venta: anulá la venta')
    await sql`delete from cc_movimientos where id = ${id}`
  }, 'Movimiento borrado')
}

// ---------- gastos ----------
export async function guardarGasto(g: { fecha: string; categoria: string; descripcion?: string; monto: number | string; medio_pago: string }) {
  return accion(async () => {
    if (!n(g.monto)) throw new ErrorUsuario('Falta el monto')
    await sql`insert into gastos (fecha, categoria, descripcion, monto, medio_pago)
      values (${g.fecha || hoyLocal()}, ${g.categoria || 'Otros'}, ${txt(g.descripcion)}, ${n(g.monto)}, ${g.medio_pago || 'Efectivo'})`
  }, 'Gasto agregado')
}

export async function borrarGasto(id: number) {
  return accion(async () => { await sql`delete from gastos where id = ${id}` }, 'Gasto borrado')
}

// ---------- caja ----------
export async function cerrarCaja(fecha: string, d: { efectivo_inicial: number | string; efectivo_contado: number | string; notas?: string }) {
  return accion(async () => {
    const c = await resumenCaja(fecha)
    const inicial = nOrNull(d.efectivo_inicial) ?? c.efectivo.inicial
    const esperado = inicial + c.efectivo.ventas + c.efectivo.cobros - c.efectivo.gastos
    const contado = nOrNull(d.efectivo_contado)
    const resumen = { ventas: c.ventas, porMedio: c.porMedio, cobros: c.cobros, gastos: c.gastos, ganancia_bruta: c.ganancia_bruta, resultado: c.resultado }
    await sql`insert into cierres (fecha, efectivo_inicial, efectivo_contado, efectivo_esperado, diferencia, resumen, notas)
      values (${fecha}, ${inicial}, ${contado}, ${esperado}, ${contado == null ? null : contado - esperado}, ${sql.json(resumen)}, ${txt(d.notas)})
      on conflict (fecha) do update set efectivo_inicial = excluded.efectivo_inicial, efectivo_contado = excluded.efectivo_contado,
        efectivo_esperado = excluded.efectivo_esperado, diferencia = excluded.diferencia, resumen = excluded.resumen, notas = excluded.notas,
        creado = ${ahoraLocal()}`
  }, 'Caja cerrada')
}

// ---------- configuración ----------
const CLAVES = ['negocio', 'medios_pago', 'descuento_revendedor', 'categorias_gastos',
  'tn_store_id', 'tn_token', 'tn_email', 'tn_auto_stock', 'tn_app_id', 'tn_client_secret',
  'arca_cuit', 'arca_razon_social', 'arca_domicilio', 'arca_iibb', 'arca_inicio', 'arca_condicion', 'arca_pto_vta', 'arca_alicuota', 'arca_produccion']

export async function guardarConfig(d: Record<string, string>) {
  return accion(async () => {
    const filas = Object.entries(d)
      .filter(([k, v]) => CLAVES.includes(k) && !(['tn_token', 'tn_client_secret'].includes(k) && String(v).startsWith('••••')))
      .map(([clave, valor]) => ({ clave, valor: String(valor ?? '').trim() }))
    if (filas.length) await sql`insert into config ${sql(filas)} on conflict (clave) do update set valor = excluded.valor`
  }, 'Configuración guardada')
}

// ---------- Tienda Nube ----------
export const tnProbar = async () => accion(TN.probar)
export const tnProductos = async () => accion(TN.productosTN)
export const tnVincularAuto = async () => accion(TN.vincularAuto)
export const tnImportar = async (desde: string) => accion(() => TN.importarOrdenes(desde))
export const tnRecalcularCostos = async () => accion(TN.recalcularCostos)
export const tnPublicar = async (opc: { stock: boolean; precio: boolean }) => accion(() => TN.publicar(null, opc))
export const tnTraerStock = async () => accion(TN.traerStock)
export async function tnVincular(productoId: number, tnProductId: number | null, tnVariantId: number | null) {
  return accion(async () => {
    await sql`update productos set tn_product_id = ${tnProductId}, tn_variant_id = ${tnVariantId} where id = ${productoId}`
  })
}
/** Dirección pública del aviso: la de producción en Vercel (las de cada deploy piden login de Vercel) */
async function urlAviso() {
  const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL
  if (prodHost) return `https://${prodHost}/api/tn/webhook`
  const h = await headers()
  const host = h.get('x-forwarded-host') || h.get('host') || 'localhost'
  return `${h.get('x-forwarded-proto') || 'https'}://${host}/api/tn/webhook`
}
export const tnAvisoActivar = async () => accion(async () => TN.activarAviso(await urlAviso()), 'Importación automática activada')
export const tnAvisoDesactivar = async () => accion(TN.desactivarAviso, 'Importación automática desactivada')
export async function tnUrlAutorizar() {
  await requireSession()
  const cfg = await getConfig()
  return cfg.tn_app_id ? `https://www.tiendanube.com/apps/${encodeURIComponent(cfg.tn_app_id)}/authorize` : null
}

// ---------- Facturación electrónica ARCA ----------
export const arcaProbar = async () => accion(ARCA.probar)
export const arcaGenerarClave = async (alias: string) => accion(() => ARCA.generarClave(alias), 'Clave y pedido de certificado generados')
export const arcaImportarClave = async (pem: string) => accion(() => ARCA.importarClave(pem), 'Clave privada guardada')
export const arcaGuardarCertificado = async (entorno: 'homo' | 'prod', pem: string) =>
  accion(() => ARCA.guardarCertificado(entorno, pem), pem.trim() ? 'Certificado guardado' : 'Certificado borrado')
export const arcaVerificarPendientes = async () => accion(ARCA.verificarPendientes)
export const arcaFacturar = async (ventaId: number, receptor?: Receptor) => accion(() => ARCA.facturarVenta(ventaId, receptor), 'Comprobante autorizado por ARCA')
export async function arcaReceptor(ventaId: number) {
  await requireSession()
  return ARCA.receptorDeVenta(ventaId)
}
