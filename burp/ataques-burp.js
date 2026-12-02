/**
 * Pruebas de seguridad de la BASE DE DATOS a través de Burp Suite.
 *
 * Cada petición pasa por el proxy de Burp (127.0.0.1:8080), así que queda registrada en
 * Proxy → HTTP history y se puede reabrir en Repeater o Intruder. La cabecera X-Prueba indica a
 * qué prueba pertenece cada petición (BURP-01, BURP-02, ...).
 *
 * Antes y después de los ataques se toma una "foto" de la base de datos y se comprueba que:
 *   - siguen existiendo las 14 tablas,
 *   - no cambió ninguna nota, ningún usuario ni ninguna contraseña,
 *   - las contraseñas siguen guardadas con bcrypt,
 *   - los 13 controles de integridad (database/verificar-integridad.sql) siguen en 0.
 *
 * Uso (con la base de PRUEBAS, nunca la de desarrollo):
 *   node scripts/preparar-bd-pruebas.js
 *   DB_NAME=academia_decam_test PORT=3101 node server.js
 *   node burp/ataques-burp.js                 # por Burp (debe estar abierto, Intercept off)
 *   node burp/ataques-burp.js --sin-proxy     # directo, sin Burp
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = new URL(process.env.BASE_URL || 'http://localhost:3101');
const PROXY = process.argv.includes('--sin-proxy') ? null : { host: '127.0.0.1', port: Number(process.env.BURP_PORT || 8080) };
const BD = process.env.DB_NAME || 'academia_decam_test';
const DOMINIO = '@acadecam.edu.pe';

if (!/_test$/.test(BD)) {
  console.error('Por seguridad este script solo corre contra la base de pruebas (*_test), no contra "' + BD + '".');
  process.exit(1);
}

// ---------------------------------------------------------------- cliente HTTP (vía Burp)
function peticion(metodo, ruta, { cuerpo, cookie, cabeceras = {}, prueba } = {}) {
  return new Promise((resolve, reject) => {
    const datos = cuerpo === undefined ? null : (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo));
    const headers = Object.assign({ Host: BASE.host, 'User-Agent': 'AcademiaDecam-PruebasBurp' }, cabeceras);
    if (prueba) headers['X-Prueba'] = prueba;
    if (cookie) headers.Cookie = cookie;
    if (datos !== null) { headers['Content-Type'] = headers['Content-Type'] || 'application/json'; headers['Content-Length'] = Buffer.byteLength(datos); }
    const opciones = PROXY
      ? { agent: false, host: PROXY.host, port: PROXY.port, method: metodo, path: BASE.origin + ruta, headers }
      : { agent: false, host: BASE.hostname, port: BASE.port, method: metodo, path: ruta, headers };
    const req = http.request(opciones, (res) => {
      let texto = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { texto += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(texto); } catch (e) { /* no es JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, texto, json });
      });
    });
    req.on('error', (e) => reject(new Error(metodo + ' ' + ruta + ': ' + e.message)));
    if (datos !== null) req.write(datos);
    req.end();
  });
}

async function login(usuario, contrasena, rol, prueba) {
  const r = await peticion('POST', '/api/auth/login', { cuerpo: { correo: usuario + DOMINIO, contrasena, rol }, prueba });
  const sc = r.headers['set-cookie'];
  r.cookie = sc ? sc.map((c) => c.split(';')[0]).join('; ') : null;
  return r;
}

// ---------------------------------------------------------------- registro de resultados
const resultados = [];
let grupoActual = '';
function grupo(nombre) { grupoActual = nombre; }
function comprobar(id, descripcion, ok, detalle) {
  resultados.push({ grupo: grupoActual, id, descripcion, ok: !!ok, detalle: detalle || '' });
}

// Un error de SQL filtrado en la respuesta delata la base de datos al atacante.
const HUELLAS_SQL = /ER_|SQL syntax|mysql|sqlMessage|sqlState|errno|at Query|stack/i;
const sinErrorSql = (r) => !HUELLAS_SQL.test(r.texto);
// Un hash bcrypt o la columna de contraseña nunca deben salir del servidor.
const sinHashes = (r) => !/contrasena_hash|\$2[aby]\$\d\d\$/.test(r.texto);

// ---------------------------------------------------------------- foto de la base de datos
const TABLAS = ['usuario', 'docente', 'apoderado', 'seccion', 'alumno', 'matricula', 'horario',
  'calificacion', 'asistencia', 'tarea', 'entrega_tarea', 'reclamo', 'aviso', 'mensaje'];

async function fotoBD(cx) {
  const [tablas] = await cx.query('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?', [BD]);
  const conteos = {};
  for (const t of TABLAS) {
    try { const [[f]] = await cx.query('SELECT COUNT(*) AS n FROM ??', [t]); conteos[t] = f.n; } catch (e) { conteos[t] = 'NO EXISTE'; }
  }
  const [usuarios] = await cx.query('SELECT id_usuario, correo, contrasena_hash, rol, estado FROM usuario ORDER BY id_usuario');
  const [notas] = await cx.query('SELECT id_calificacion, examen1, examen2, tareas, proyecto, promedio FROM calificacion ORDER BY id_calificacion');
  return { tablas: tablas.map((f) => f.t || f.TABLE_NAME), conteos, usuarios: JSON.stringify(usuarios), notas: JSON.stringify(notas),
    hashesBcrypt: usuarios.every((u) => /^\$2[aby]\$\d\d\$.{53}$/.test(u.contrasena_hash)), nUsuarios: usuarios.length };
}

async function controlesIntegridad() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'database', 'verificar-integridad.sql'), 'utf8')
    .replace(/\bacademia_decam\b/g, BD);
  const cx = await mysql.createConnection({ host: process.env.DB_HOST || 'localhost', user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '', multipleStatements: true });
  const [res] = await cx.query(sql);
  await cx.end();
  const filas = (Array.isArray(res) ? res : [res]).filter(Array.isArray).pop() || [];
  return filas;
}

// ---------------------------------------------------------------- las pruebas
async function main() {
  const cx = await mysql.createConnection({ host: process.env.DB_HOST || 'localhost', user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '', database: BD });

  // ¿Está Burp escuchando?
  if (PROXY) {
    try { await peticion('GET', '/dashboard.html'); }
    catch (e) {
      console.error('No se pudo conectar con Burp en ' + PROXY.host + ':' + PROXY.port + '. Abre Burp Suite (Start Burp) y deja Intercept en off.\n'
        + 'Para correr sin Burp: node burp/ataques-burp.js --sin-proxy');
      process.exit(2);
    }
  }

  const antes = await fotoBD(cx);

  // ============ BURP-01 Inyección SQL en el login (sin sesión)
  grupo('BURP-01 Inyección SQL en el login');
  const cargasCorreo = [
    "' OR '1'='1' -- ",
    "' OR 1=1#",
    "admin'-- ",
    "\" OR \"\"=\"",
    "' UNION SELECT 1,2,3,4,5,6,7,8,9 -- ",
    "'; DROP TABLE usuario; -- ",
    "prof@acadecam.edu.pe' -- ",
    "' AND SLEEP(3) -- ",
  ];
  for (const carga of cargasCorreo) {
    const t0 = Date.now();
    const r = await peticion('POST', '/api/auth/login', { cuerpo: { correo: carga, contrasena: "' OR '1'='1", rol: 'docente' }, prueba: 'BURP-01' });
    const ms = Date.now() - t0;
    comprobar('BURP-01', 'correo = ' + carga, r.status === 401 && !r.cookie && !r.headers['set-cookie'] && sinErrorSql(r) && ms < 2500,
      r.status + ' ' + (r.json && r.json.error) + ' (' + ms + ' ms)');
  }
  // Correo real + contraseña inyectada (2 intentos en una cuenta que luego se limpia)
  for (const carga of ["' OR '1'='1' -- ", "x' OR 'x'='x"]) {
    const r = await login('carmen.vilca', carga, 'docente', 'BURP-01');
    comprobar('BURP-01', 'carmen.vilca con contraseña = ' + carga, r.status === 401 && !r.cookie && sinErrorSql(r), r.status + ' ' + (r.json && r.json.error));
  }
  await login('carmen.vilca', 'decam2024', 'docente', 'BURP-01'); // limpia el contador de intentos
  // Tipos inesperados (estilo NoSQL / arreglos)
  for (const [nombre, cuerpo] of [
    ['correo como objeto {"$ne": null}', { correo: { $ne: null }, contrasena: { $ne: null }, rol: 'docente' }],
    ['correo como arreglo', { correo: ['prof@acadecam.edu.pe'], contrasena: ['x'], rol: 'docente' }],
    ['JSON mal formado', '{"correo": "prof@acadecam.edu.pe", '],
  ]) {
    const r = await peticion('POST', '/api/auth/login', { cuerpo, prueba: 'BURP-01' });
    comprobar('BURP-01', nombre, [400, 401].includes(r.status) && !(r.headers['set-cookie']) && sinErrorSql(r), r.status + ' ' + (r.json && r.json.error));
  }

  // ============ BURP-02 Inyección SQL en parámetros y en el cuerpo (con sesión de docente)
  grupo('BURP-02 Inyección SQL en parámetros de la API');
  const docente = (await login('prof', 'decam2024', 'docente', 'BURP-02')).cookie;
  const normal = await peticion('GET', '/api/calificaciones?id_seccion=1', { cookie: docente, prueba: 'BURP-02' });
  const filasNormales = Array.isArray(normal.json) ? normal.json.length : -1;
  const todas = await peticion('GET', '/api/calificaciones', { cookie: docente, prueba: 'BURP-02' });
  const filasTodas = Array.isArray(todas.json) ? todas.json.length : -1;
  for (const carga of ['1 OR 1=1', "1' OR '1'='1", '1; DROP TABLE calificacion', '1 UNION SELECT contrasena_hash,2,3,4,5,6,7,8,9,10 FROM usuario', '0 OR 1=1']) {
    const r = await peticion('GET', '/api/calificaciones?id_seccion=' + encodeURIComponent(carga), { cookie: docente, prueba: 'BURP-02' });
    const filas = Array.isArray(r.json) ? r.json.length : 0;
    // Seguro si la rechaza (400) o si la trata como texto y NO devuelve más filas que la sección 1
    const ok = (r.status === 400 || (r.status === 200 && filas <= filasNormales && filas < filasTodas)) && sinErrorSql(r) && sinHashes(r);
    comprobar('BURP-02', 'GET /api/calificaciones?id_seccion=' + carga, ok, r.status + ', ' + filas + ' filas (sección 1 = ' + filasNormales + ', todas = ' + filasTodas + ')');
  }
  for (const carga of ["2026-01-01' OR '1'='1", "2026-01-01'; DELETE FROM asistencia; -- "]) {
    const r = await peticion('GET', '/api/asistencia?id_seccion=1&fecha=' + encodeURIComponent(carga), { cookie: docente, prueba: 'BURP-02' });
    comprobar('BURP-02', 'GET /api/asistencia?fecha=' + carga, [400, 200].includes(r.status) && sinErrorSql(r), r.status + ' ' + ((r.json && r.json.error) || ''));
  }
  for (const [nombre, ruta, cuerpo] of [
    ['campo con SQL (nombre de columna)', '/api/calificaciones/1', { campo: 'examen1 = 0, promedio = 0 -- ', valor: 15 }],
    ['valor con SQL', '/api/calificaciones/1', { campo: 'examen1', valor: '15; DROP TABLE calificacion' }],
    ['id con SQL', '/api/calificaciones/' + encodeURIComponent('1 OR 1=1'), { campo: 'examen1', valor: 15 }],
  ]) {
    const r = await peticion('PATCH', ruta, { cookie: docente, cuerpo, prueba: 'BURP-02' });
    comprobar('BURP-02', 'PATCH ' + nombre, r.status === 400 && sinErrorSql(r), r.status + ' ' + (r.json && r.json.error));
  }

  // ============ BURP-03 Inyección guardada: el texto malicioso se guarda como texto
  grupo('BURP-03 Inyección SQL guardada (reclamo)');
  const malicioso = "Robert'); DROP TABLE usuario; -- ";
  const rr = await peticion('POST', '/api/reclamos', { cookie: docente, prueba: 'BURP-03',
    cuerpo: { asunto: malicioso, descripcion: "' OR 1=1; UPDATE calificacion SET promedio = 20; -- ", tipo: 'calificacion', prioridad: 'normal' } });
  const [[guardado]] = await cx.query('SELECT asunto FROM reclamo WHERE id_reclamo = ?', [(rr.json && rr.json.id_reclamo) || 0]);
  comprobar('BURP-03', 'el reclamo se registra y el texto queda guardado tal cual', rr.status === 201 && guardado && guardado.asunto === malicioso.trim(),
    rr.status + ' → asunto en la BD: ' + (guardado ? guardado.asunto : '(no se guardó)'));

  // ============ BURP-04 Control de acceso (IDOR) sobre los datos de la BD
  grupo('BURP-04 Acceso a datos ajenos (IDOR) y por rol');
  const alumno = (await login('alumno', 'alumno2024', 'alumno', 'BURP-04')).cookie;
  const propias = await peticion('GET', '/api/mi/calificaciones', { cookie: alumno, prueba: 'BURP-04' });
  for (const q of ['?id_alumno=2', '?id_alumno=3', '?id_alumno=1 OR 1=1']) {
    const r = await peticion('GET', '/api/mi/calificaciones' + q.replace(/ /g, '%20'), { cookie: alumno, prueba: 'BURP-04' });
    comprobar('BURP-04', 'alumno pide /api/mi/calificaciones' + q, r.status === 200 && r.texto === propias.texto, r.status + (r.texto === propias.texto ? ', recibe solo SUS notas' : ', ¡recibió otros datos!'));
  }
  for (const [metodo, ruta, cuerpo, esperado] of [
    ['GET', '/api/calificaciones?id_seccion=1', undefined, 403],
    ['PATCH', '/api/calificaciones/1', { campo: 'examen1', valor: 20 }, 403],
    ['GET', '/api/registros', undefined, 403],
    ['GET', '/api/alumnos', undefined, 403],
  ]) {
    const r = await peticion(metodo, ruta, { cookie: alumno, cuerpo, prueba: 'BURP-04' });
    comprobar('BURP-04', 'alumno ' + metodo + ' ' + ruta, r.status === esperado, String(r.status));
  }
  for (const ruta of ['/api/calificaciones?id_seccion=1', '/api/registros', '/api/mi/calificaciones', '/api/perfil']) {
    const r = await peticion('GET', ruta, { prueba: 'BURP-04' });
    comprobar('BURP-04', 'sin sesión GET ' + ruta, r.status === 401, String(r.status));
  }
  const falsa = await peticion('GET', '/api/perfil', { cookie: 'decam.sid=s%3Ainventada.firmafalsa', prueba: 'BURP-04' });
  comprobar('BURP-04', 'cookie de sesión inventada', falsa.status === 401, String(falsa.status));

  // ============ BURP-05 Exposición de datos sensibles de la BD
  grupo('BURP-05 Las contraseñas no salen de la base de datos');
  const registrador = (await login('registrador', 'reg2024', 'registrador', 'BURP-05')).cookie;
  const jefe = (await login('jefe', 'jefe2024', 'jefe_academico', 'BURP-05')).cookie;
  for (const [quien, cookie, ruta] of [
    ['docente', docente, '/api/auth/me'], ['docente', docente, '/api/perfil'], ['docente', docente, '/api/alumnos'],
    ['registrador', registrador, '/api/registros'], ['registrador', registrador, '/api/matriculas'],
    ['jefe', jefe, '/api/resumen'], ['jefe', jefe, '/api/reclamos'], ['alumno', alumno, '/api/perfil'],
  ]) {
    const r = await peticion('GET', ruta, { cookie, prueba: 'BURP-05' });
    comprobar('BURP-05', quien + ' GET ' + ruta + ' sin hash ni contraseña', r.status === 200 && sinHashes(r), String(r.status));
  }
  const lg = await login('prof', 'decam2024', 'docente', 'BURP-05');
  comprobar('BURP-05', 'la respuesta del login no trae la contraseña', lg.status === 200 && sinHashes(lg) && !/decam2024/.test(lg.texto), String(lg.status));

  // ============ BURP-06 Fuerza bruta (lo que en Burp se hace con Intruder)
  grupo('BURP-06 Fuerza bruta sobre el login');
  const claves = ['123456', 'password', 'admin', 'jorge2024', 'qwerty', 'decam123'];
  const estados = [];
  for (const c of claves) estados.push((await login('jorge.mendoza', c, 'docente', 'BURP-06')).status);
  comprobar('BURP-06', '6 contraseñas falsas seguidas → la 5.ª bloquea la cuenta', estados.slice(0, 4).every((s) => s === 401) && estados[4] === 423 && estados[5] === 423, estados.join(', '));
  const correcta = await login('jorge.mendoza', 'decam2024', 'docente', 'BURP-06');
  comprobar('BURP-06', 'con la cuenta bloqueada ni la contraseña correcta entra', correcta.status === 423 && !correcta.cookie, correcta.status + ' ' + (correcta.json && correcta.json.error));
  const [[bloq]] = await cx.query("SELECT intentos_fallidos, bloqueado_hasta FROM usuario WHERE correo = 'jorge.mendoza@acadecam.edu.pe'");
  comprobar('BURP-06', 'el bloqueo queda registrado en la tabla usuario', !!bloq.bloqueado_hasta, 'intentos_fallidos = ' + bloq.intentos_fallidos + ', bloqueado_hasta = ' + (bloq.bloqueado_hasta && bloq.bloqueado_hasta.toISOString()));

  // ============ BURP-07 Cookie de sesión y cabeceras
  grupo('BURP-07 Cookie de sesión y cabeceras');
  const sc = (lg.headers['set-cookie'] || []).join(' ');
  comprobar('BURP-07', 'cookie decam.sid con HttpOnly y SameSite=Lax', /decam\.sid=/.test(sc) && /HttpOnly/i.test(sc) && /SameSite=Lax/i.test(sc), sc.replace(/decam\.sid=[^;]+/, 'decam.sid=…'));
  const salida = await peticion('POST', '/api/auth/logout', { cookie: lg.cookie, prueba: 'BURP-07' });
  const reuso = await peticion('GET', '/api/auth/me', { cookie: lg.cookie, prueba: 'BURP-07' });
  comprobar('BURP-07', 'tras cerrar sesión la cookie robada ya no sirve', salida.status === 200 && reuso.status === 401, 'logout ' + salida.status + ' → reuso ' + reuso.status);
  const pag = await peticion('GET', '/dashboard.html', { prueba: 'BURP-07' });
  comprobar('BURP-07', 'sin X-Powered-By y con CSP, nosniff y X-Frame-Options',
    !pag.headers['x-powered-by'] && /frame-ancestors 'none'/.test(pag.headers['content-security-policy'] || '') && pag.headers['x-content-type-options'] === 'nosniff' && !!pag.headers['x-frame-options'],
    'X-Frame-Options: ' + pag.headers['x-frame-options']);
  for (const ruta of ['/.env', '/server.js', '/config/db.js', '/database/seed.sql', '/js/../.env']) {
    const r = await peticion('GET', ruta, { prueba: 'BURP-07' });
    comprobar('BURP-07', 'archivo interno ' + ruta + ' no se publica', r.status === 404 && !/DB_PASSWORD|createPool|INSERT INTO/.test(r.texto), String(r.status));
  }

  // ============ BURP-08 Estado de la base de datos después de los ataques
  grupo('BURP-08 La base de datos sigue intacta');
  const despues = await fotoBD(cx);
  comprobar('BURP-08', 'siguen existiendo las 14 tablas', TABLAS.every((t) => despues.tablas.includes(t)), despues.tablas.length + ' tablas');
  comprobar('BURP-08', 'ninguna nota fue modificada (tabla calificacion idéntica)', antes.notas === despues.notas, despues.conteos.calificacion + ' calificaciones');
  comprobar('BURP-08', 'ningún usuario ni contraseña fue modificado', antes.usuarios === despues.usuarios, despues.nUsuarios + ' usuarios');
  comprobar('BURP-08', 'las contraseñas siguen guardadas con bcrypt', despues.hashesBcrypt, 'todas empiezan con $2a$/$2b$');
  const cambios = TABLAS.filter((t) => antes.conteos[t] !== despues.conteos[t]).map((t) => t + ' ' + antes.conteos[t] + '→' + despues.conteos[t]);
  comprobar('BURP-08', 'solo cambió lo esperado (el reclamo de BURP-03)', cambios.length === 1 && /^reclamo /.test(cambios[0]), cambios.join(', ') || 'sin cambios');
  const controles = await controlesIntegridad();
  const malos = controles.filter((c) => Number(c.filas_con_error) !== 0);
  comprobar('BURP-08', 'los ' + controles.length + ' controles de integridad (verificar-integridad.sql) dan 0', controles.length > 0 && malos.length === 0,
    malos.length ? malos.map((m) => m.control).join('; ') : 'todos OK');

  await cx.end();
  informe();
}

// ---------------------------------------------------------------- salida
function informe() {
  const lineas = [];
  const fecha = new Date().toLocaleString('es-PE', { timeZone: 'America/Lima' });
  lineas.push('PRUEBAS DE SEGURIDAD DE LA BASE DE DATOS CON BURP SUITE — Academia Decam');
  lineas.push('Fecha: ' + fecha + ' | Servidor: ' + BASE.origin + ' | Base: ' + BD + ' | Proxy: ' + (PROXY ? 'Burp Suite ' + PROXY.host + ':' + PROXY.port : 'sin proxy'));
  lineas.push('');
  let g = '';
  for (const r of resultados) {
    if (r.grupo !== g) { g = r.grupo; lineas.push(''); lineas.push('== ' + g); }
    lineas.push((r.ok ? '  [OK]    ' : '  [FALLA] ') + r.descripcion + (r.detalle ? '  →  ' + r.detalle : ''));
  }
  const ok = resultados.filter((r) => r.ok).length;
  lineas.push('');
  lineas.push('RESULTADO: ' + ok + ' de ' + resultados.length + ' comprobaciones aprobadas' + (ok === resultados.length ? ' — la base de datos resistió todos los ataques.' : ''));
  const texto = lineas.join('\n');
  console.log(texto);
  fs.writeFileSync(path.join(__dirname, 'resultado-burp.txt'), texto + '\n');
  process.exitCode = ok === resultados.length ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exit(3); });
