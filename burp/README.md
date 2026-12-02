# Base de datos verificada con Burp Suite

Pruebas de seguridad sobre la base de datos MySQL de Academia Decam hechas con **Burp Suite Community Edition**: todas las peticiones de ataque pasan por el proxy de Burp (Proxy → HTTP history) y, al terminar, se comprueba directamente en MySQL que la base de datos quedó intacta.

| Archivo | Contenido |
|---|---|
| `ataques-burp.js` | Lanza los ataques a través de Burp y verifica la base de datos antes y después |
| `resultado-burp.txt` | Resultado de la última ejecución |

## Qué se probó

| Prueba | Ataque | Resultado esperado |
|---|---|---|
| BURP-01 | Inyección SQL en el login (`' OR '1'='1' --`, `UNION SELECT`, `DROP TABLE`, `SLEEP`, objetos y arreglos en lugar de texto) | 401 sin sesión ni mensajes de error de MySQL |
| BURP-02 | Inyección SQL en parámetros (`id_seccion=1 OR 1=1`, `UNION SELECT contrasena_hash…`, fecha y campos del PATCH de notas) | 400: la entrada se valida antes de llegar a la consulta |
| BURP-03 | Inyección guardada: reclamo con `Robert'); DROP TABLE usuario; --` | Se guarda como texto; la tabla `usuario` sigue existiendo |
| BURP-04 | IDOR y control por rol: un alumno cambia `id_alumno` o pide rutas del docente o registrador; peticiones sin sesión o con cookie inventada | Solo ve sus datos; 403 / 401 |
| BURP-05 | Exposición de datos: ninguna respuesta trae `contrasena_hash` ni hashes bcrypt | Sin hashes en ninguna respuesta |
| BURP-06 | Fuerza bruta (Intruder) sobre el login | La 5.ª contraseña falsa bloquea la cuenta (423) y el bloqueo queda en la tabla `usuario` |
| BURP-07 | Cookie `decam.sid`, cierre de sesión, cabeceras y archivos internos (`.env`, `server.js`, `seed.sql`) | HttpOnly + SameSite; la cookie no sirve tras el logout; los archivos dan 404 |
| BURP-08 | Estado de la BD después de todo | 14 tablas, notas y usuarios idénticos, contraseñas en bcrypt y los 14 controles de `verificar-integridad.sql` en 0 |

**Por qué resiste:** todas las consultas usan parámetros (`?`) de mysql2, así que lo que escribe el atacante siempre es un dato y nunca código SQL. Además, los ids, fechas, notas y nombres de columna se validan antes de consultar, y el acceso se decide con la sesión del servidor, no con lo que envía el navegador.

## Cómo ejecutarlo

Se usa la base de **pruebas**; la de desarrollo no se toca.

```bash
node scripts/preparar-bd-pruebas.js
DB_NAME=academia_decam_test PORT=3101 node server.js
```

Abre Burp Suite (**Temporary project** → **Use Burp defaults** → **Start Burp**) y deja **Proxy → Intercept is off**. En otra terminal:

```bash
node burp/ataques-burp.js
```

En Burp, **Proxy → HTTP history** muestra cada ataque; la cabecera `X-Prueba` indica a qué prueba pertenece. Sin Burp abierto: `node burp/ataques-burp.js --sin-proxy`.

## Demostración en vivo para la expo

1. **Proxy → Intercept → Open browser** y entra a `http://localhost:3101`. Inicia sesión como docente.
2. **Interceptar el login:** activa *Intercept is on*, vuelve a iniciar sesión y muestra la petición frenada con el correo y la contraseña. Pulsa *Forward*.
3. **Inyección SQL con Repeater:** en HTTP history, clic derecho sobre `POST /api/auth/login` → *Send to Repeater*. Cambia el correo por `' OR '1'='1' -- ` y pulsa *Send* → **401**: no entra.
4. **Datos ajenos (IDOR):** inicia sesión como alumno y manda `GET /api/mi/calificaciones` a Repeater. Agrega `?id_alumno=2` → recibe solo sus propias notas.
5. **Fuerza bruta con Intruder:** manda el login de `jorge.mendoza` a Intruder, marca la contraseña como posición (*Add §*), pega 6 contraseñas en *Payloads* y pulsa *Start attack* → 401, 401, 401, 401, **423**.
6. **Comprobar la BD:** `node burp/ataques-burp.js` muestra que la base de datos quedó igual.

Para repetir la demo desde cero: `node scripts/preparar-bd-pruebas.js` (también desbloquea a jorge.mendoza).
