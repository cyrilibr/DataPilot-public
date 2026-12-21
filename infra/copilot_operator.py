"""Trusted provisioning and re-attestation. Never import in the serving process."""

from ipaddress import IPv4Address
from pathlib import Path

import psycopg
from psycopg import sql

from backend.copilot_catalog import COLUMNS, DATASET
from backend.copilot_guard import audit_registry
from backend.copilot_readiness import DATABASE, ROLE, Record, Unavailable, digest, manifest
from backend.copilot_results import require
from warehouse.gold_validation import verify_publication

ROOT = Path(__file__).parent
SETTINGS = {"search_path": "pg_catalog, pg_temp", "default_transaction_read_only": "on",
            "statement_timeout": "2s", "lock_timeout": "250ms", "idle_in_transaction_session_timeout": "3s",
            "work_mem": "4MB", "temp_file_limit": "16MB", "max_parallel_workers_per_gather": "0"}


def _authentication(db, client):
    require(str(IPv4Address(client)) == client)
    rules = db.execute("""
        SELECT type, database, user_name, address, netmask, auth_method, options, error
        FROM pg_hba_file_rules ORDER BY rule_number
    """).fetchall()
    require(all(row[-1] is None for row in rules))
    require([(r[0], r[1], r[2], r[3], r[5]) for r in rules[:5]] == [
        ("local", ["all"], [ROLE], None, "reject"),
        ("local", ["replication"], [ROLE], None, "reject"),
        ("host", [DATABASE], [ROLE], client, "scram-sha-256"),
        ("host", ["replication"], [ROLE], "all", "reject"),
        ("host", ["all"], [ROLE], "all", "reject")])
    require(rules[2][4] == "255.255.255.255" and not rules[2][6])
    return rules


def _privileges(db, login):
    role = db.execute("""
        SELECT oid, rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
               rolreplication, rolbypassrls, rolconnlimit, rolconfig
        FROM pg_roles WHERE rolname='datapilot_copilot'
    """).fetchone()
    require(role and role[1:] == (login, False, False, False, False, False, False, 2, None))
    oid = role[0]
    require(not db.execute("SELECT 1 FROM pg_auth_members WHERE roleid=%s OR member=%s", (oid, oid)).fetchone())
    require(not db.execute("""
        SELECT 1 FROM pg_shdepend WHERE refclassid='pg_authid'::regclass
        AND refobjid=%s AND deptype='o'
    """, (oid,)).fetchone())
    require(db.execute("""
        SELECT has_database_privilege('datapilot_copilot',current_database(),'CONNECT'),
               has_database_privilege('datapilot_copilot',current_database(),'CREATE,TEMP,CONNECT WITH GRANT OPTION')
    """).fetchone() == (True, False))
    settings = db.execute("""
        SELECT setconfig FROM pg_db_role_setting WHERE setrole=%s
        AND setdatabase=(SELECT oid FROM pg_database WHERE datname=current_database())
    """, (oid,)).fetchone()
    require(settings and dict(s.split("=", 1) for s in settings[0]) == SETTINGS)
    schemas = db.execute("""
        SELECT nspname, has_schema_privilege('datapilot_copilot',oid,'USAGE'),
               has_schema_privilege('datapilot_copilot',oid,'CREATE,USAGE WITH GRANT OPTION')
        FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' ORDER BY 1
    """).fetchall()
    require([(n, grant) for n, usage, grant in schemas if usage or grant] == [("gold", False)])
    tables = db.execute("""
        SELECT n.nspname||'.'||c.relname, c.relkind,
          CASE WHEN c.relkind='S' THEN has_sequence_privilege('datapilot_copilot',c.oid,'USAGE,SELECT,UPDATE')
          ELSE has_table_privilege('datapilot_copilot',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          END
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE c.relkind IN ('r','v','m','p','f','S') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        ORDER BY 1
    """).fetchall()
    require(not any(row[2] for row in tables))
    columns = db.execute("""
        SELECT n.nspname||'.'||c.relname, a.attname, format_type(a.atttypid,a.atttypmod),
               has_column_privilege('datapilot_copilot',c.oid,a.attnum,'SELECT'),
               has_column_privilege('datapilot_copilot',c.oid,a.attnum,
                                    'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
        WHERE c.relkind IN ('r','v','m','p','f') AND a.attnum>0 AND NOT a.attisdropped
          AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        ORDER BY 1,a.attnum
    """).fetchall()
    expected = [(view, name, "timestamp with time zone" if typ == "timestamptz" else typ)
                for view in sorted(COLUMNS) for name, typ in COLUMNS[view]]
    require([row[:3] for row in columns if row[3]] == expected and not any(row[4] for row in columns))
    require(not db.execute("""
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE (p.oid>=16384 OR p.prosecdef) AND has_schema_privilege('datapilot_copilot',n.oid,'USAGE')
          AND has_function_privilege('datapilot_copilot',p.oid,'EXECUTE')
    """).fetchone())
    defaults = db.execute("""
        SELECT defaclrole, defaclnamespace, defaclobjtype, defaclacl::text FROM pg_default_acl ORDER BY 1,2,3
    """).fetchall()
    require(not db.execute("""
        SELECT 1 FROM pg_default_acl, aclexplode(defaclacl) a
        WHERE a.grantee IN (0,%s) AND defaclobjtype IN ('r','S','n','f')
    """, (oid,)).fetchone())
    return role, settings, schemas, tables, columns, defaults


def _objects(db):
    objects = []
    namespaces = db.execute("""
        SELECT oid,nspname,nspowner::regrole::text FROM pg_namespace
        WHERE nspname IN ('gold','published') ORDER BY nspname
    """).fetchall()
    require(len(namespaces) == 2 and namespaces[0][2] == db.info.user and namespaces[1][2] == "datapilot_dbt")
    for view, fields in COLUMNS.items():
        table = "published." + view.removeprefix("gold.v_")
        projection = ", ".join(name for name, _ in fields)
        if view == DATASET:
            projection = ("dataset_version, source, published_at, 'BRL'::text AS currency, coverage_start, "
                          "coverage_end, greatest(coverage_start, coverage_end - 90) AS default_start, "
                          "coverage_end AS default_end")
        # Trusted operator only. PostgreSQL deparses both definitions on the same server.
        db.execute(f"CREATE TEMP VIEW copilot_reference AS SELECT {projection} FROM {table}")
        actual = db.execute("""
            SELECT v.oid,v.relowner,v.reloptions,pg_get_viewdef(v.oid),t.oid,t.relowner,
                   pg_get_viewdef('pg_temp.copilot_reference'::regclass),
                   pg_get_constraintdef(k.oid), v.relkind, t.relkind, t.relrowsecurity
            FROM pg_class v, pg_class t JOIN pg_constraint k ON k.conrelid=t.oid AND k.contype='p'
            WHERE v.oid=%s::regclass AND t.oid=%s::regclass
        """, (view, table)).fetchone()
        db.execute("DROP VIEW pg_temp.copilot_reference")
        pk = {"gold.v_dataset": "singleton", "gold.v_daily_kpis": "purchase_date",
              "gold.v_daily_category_sales": "purchase_date, category_code"}[view]
        require(actual and actual[1] == actual[5] == 10 and actual[2] is None and actual[3] == actual[6]
                and actual[7:] == (f"PRIMARY KEY ({pk})", "v", "r", False))
        columns = db.execute("""
            SELECT a.attrelid, a.attname, a.atttypid, a.atttypmod, a.attcollation,
                   coalesce(c.collisdeterministic,true), a.attnotnull
            FROM pg_attribute a LEFT JOIN pg_collation c ON a.attcollation=c.oid
            WHERE a.attrelid IN (%s,%s) AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1,a.attnum
        """, (actual[0], actual[4])).fetchall()
        require(all(c[2] < 16384 and c[3] == -1 and c[4] < 16384 and c[5]
                    and (c[0] != actual[4] or c[6]) for c in columns))
        dependencies = db.execute("""
            SELECT d.refclassid,d.refobjid,d.refobjsubid,d.deptype
            FROM pg_rewrite r JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=r.oid
            WHERE r.ev_class=%s ORDER BY 1,2,3,4
        """, (actual[0],)).fetchall()
        require(all(row[1] < 16384 or row[1] in (actual[0], actual[4]) for row in dependencies))
        objects.append((actual, columns, dependencies))
    builtins = db.execute("""
        SELECT p.oid,p.proname,p.proargtypes::text,p.prorettype,p.prosrc,p.proowner,p.prosecdef,
               has_function_privilege('datapilot_copilot',p.oid,'EXECUTE')
        FROM pg_proc p WHERE p.pronamespace='pg_catalog'::regnamespace
        AND p.proname IN ('min','max','count','sum','date_trunc','octet_length')
        ORDER BY p.oid
    """).fetchall()
    require(builtins and all(r[0] < 16384 and r[5:] == (10, False, True) for r in builtins))
    operators = db.execute("""
        SELECT o.oid,o.oprname,o.oprleft,o.oprright,o.oprcode::oid,o.oprowner
        FROM pg_operator o WHERE o.oprnamespace='pg_catalog'::regnamespace
          AND o.oprleft=o.oprright AND o.oprleft IN (1082,1114,25,1700)
          AND o.oprname IN ('<','>=','=','>') ORDER BY o.oid
    """).fetchall()
    require(len(operators) == 16 and all(r[0] < 16384 and r[4] < 16384 and r[5] == 10 for r in operators))
    casts = db.execute("""
        SELECT oid,castfunc,castmethod FROM pg_cast WHERE castsource=1082 AND casttarget=1114
    """).fetchall()
    require(len(casts) == 1 and casts[0][0] < 16384 and casts[0][1] < 16384)
    collation = db.execute("""
        SELECT oid,collprovider,collisdeterministic,collowner FROM pg_collation
        WHERE collnamespace='pg_catalog'::regnamespace AND collname='C' AND collencoding=-1
    """).fetchone()
    require(collation and collation[0] < 16384 and collation[2:] == (True, 10))
    return namespaces, objects, builtins, operators, casts, collation


def _inspect(db, address, client, login):
    db.execute("SET LOCAL search_path = pg_catalog, pg_temp")
    identity = db.execute("""
        SELECT system_identifier::text, d.oid, version(), current_setting('server_version_num')::int,
               host(inet_server_addr()), inet_server_port(), d.datcollate, d.datctype,
               current_setting('server_encoding')
        FROM pg_control_system(), pg_database d WHERE d.datname=current_database()
    """).fetchone()
    require(db.info.dbname == DATABASE and identity[3] // 10000 == 16
            and identity[4:6] == (address, 5432) and identity[-1] == "UTF8")
    rules = _authentication(db, client)
    grants = _privileges(db, login)
    return identity, grants[0][0], digest([identity, rules, grants, _objects(db)])


def _owner(db, address, cluster):
    require(db.autocommit and db.info.dbname == DATABASE and db.info.user == "postgres")
    row = db.execute("""
        SELECT system_identifier::text, oid, host(inet_server_addr()), inet_server_port()
        FROM pg_control_system(), pg_database WHERE datname=current_database()
    """).fetchone()
    require(row and row[0] == cluster and row[2:] == (address, 5432))
    return row[1]


def provision(db, target, client, cluster, remember, *, previous=None):
    """One bounded grant. Persist the recovery identity before COMMIT can be ambiguous."""
    try:
        database_oid = _owner(db, target.address, cluster)
        with db.transaction():
            db.execute("SELECT pg_advisory_xact_lock(505005)")
            if previous is None:
                db.execute((ROOT / "copilot_role.sql").read_text(encoding="utf-8"), prepare=False)
            else:
                require(db.execute("""
                    SELECT NOT rolcanlogin AND rolpassword IS NULL AND
                           NOT EXISTS (SELECT FROM pg_stat_activity WHERE usesysid = r.oid)
                    FROM pg_authid r WHERE oid=%s AND rolname='datapilot_copilot'
                """, (previous["role_oid"],)).fetchone() == (True,))
            identity, oid, _ = _inspect(db, target.address, client, False)
            require(identity[:2] == (cluster, database_oid))
            verify_publication(db)
            db.execute("SET LOCAL log_statement = 'none'")
            db.execute("SET LOCAL log_min_error_statement = 'panic'")
            expiry = db.execute("SELECT clock_timestamp() + interval '15 minutes'").fetchone()[0]
            verifier = db.pgconn.encrypt_password(target.password.encode(), ROLE.encode(), b"scram-sha-256")
            db.execute(sql.SQL("ALTER ROLE datapilot_copilot LOGIN PASSWORD {} VALID UNTIL {}").format(
                sql.Literal(verifier.decode()), sql.Literal(expiry.isoformat())))
            _, login_oid, inventory = _inspect(db, target.address, client, True)
            require(login_oid == oid)
            pin = dict(cluster=cluster, database_oid=database_oid, role_oid=oid, inventory=inventory,
                       address=target.address, client=client, expires=expiry.isoformat())
            if previous is not None:
                require(all(previous[k] == v for k, v in pin.items() if k != "expires"))
            remember(pin)
        return pin
    except Exception:
        raise Unavailable() from None


def check_pin(db, pin, record, client):
    require(pin["client"] == client and all(pin[key] == getattr(record, key)
            for key in ("cluster", "database_oid", "role_oid", "inventory", "address")))
    require(db.execute("""
        SELECT rolvaliduntil = %s::timestamptz AND rolvaliduntil > clock_timestamp() + interval '5 minutes'
        FROM pg_roles WHERE oid = %s AND rolname = 'datapilot_copilot' AND rolcanlogin
    """, (pin["expires"], pin["role_oid"])).fetchone() == (True,))


def contain(db, pin):
    """Independent owner session after stopping bootstrap and fencing the worker."""
    require(_owner(db, pin["address"], pin["cluster"]) == pin["database_oid"])
    with db.transaction():
        db.execute("SET LOCAL lock_timeout = '2s'")
        db.execute("SELECT pg_advisory_xact_lock(505005)")
        rows = db.execute("SELECT oid, rolname FROM pg_roles WHERE oid=%s OR rolname='datapilot_copilot'",
                          (pin["role_oid"],)).fetchall()
        if not rows:
            require(not db.execute("SELECT 1 FROM pg_stat_activity WHERE usesysid=%s", (pin["role_oid"],)).fetchone())
            return
        require(rows == [(pin["role_oid"], ROLE)])
        db.execute("ALTER ROLE datapilot_copilot NOLOGIN PASSWORD NULL")
    db.execute("SELECT pg_terminate_backend(pid, 2000) FROM pg_stat_activity WHERE usesysid=%s",
               (pin["role_oid"],))
    require(db.execute("""
        SELECT NOT rolcanlogin AND rolpassword IS NULL AND
               NOT EXISTS (SELECT FROM pg_stat_activity WHERE usesysid = r.oid)
        FROM pg_authid r WHERE oid=%s AND rolname='datapilot_copilot'
    """, (pin["role_oid"],)).fetchone() == (True,))


def attest(db, address, client, challenge, key):
    """Run independently at startup and each renewal. A failure must revoke admission."""
    try:
        audit_registry()
        with db.transaction():
            db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            db.execute("SET LOCAL lock_timeout = '1s'")
            db.execute("SET LOCAL statement_timeout = '10s'")
            identity, role_oid, fingerprint = _inspect(db, address, client, True)
            verify_publication(db)
        record = Record(challenge, address, DATABASE, ROLE, identity[0], identity[1],
                        role_oid, identity[3], fingerprint, manifest())
        return record, record.mac(key)
    except Exception:
        raise Unavailable() from None


def refresh(db, target, client, gate, key):
    """Local operator harness. A failed independent renewal always revokes the old record."""
    try:
        gate.accept(*attest(db, target.address, client, gate.new_challenge(), key))
    except Exception:
        gate.invalidate()
        raise Unavailable() from None
