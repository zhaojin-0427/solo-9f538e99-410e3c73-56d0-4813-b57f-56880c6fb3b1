"""Flask 提词台：导播台 + 主持人读稿窗 + 译员读稿窗。"""

from __future__ import annotations

import os
import re

from flask import Flask, jsonify, render_template, request

from db import Store, ValidationError

OP_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{8,80}$")


def create_app(db_path: str | None = None) -> Flask:
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024
    app.json.ensure_ascii = False
    app.config["STORE"] = Store(
        db_path
        or os.environ.get(
            "PROMPTER_DB",
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "prompter.sqlite3"),
        )
    )

    def store() -> Store:
        return app.config["STORE"]

    def json_body() -> dict:
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise ValidationError("invalid_json", "请求体必须是 JSON 对象。")
        return data

    def require_op_id(data: dict) -> str:
        op_id = data.get("op_id")
        if not isinstance(op_id, str) or not OP_ID_RE.fullmatch(op_id):
            raise ValidationError(
                "invalid_op_id",
                "缺少或不合法的 op_id（8-80 位字母、数字、点、下划线、冒号、连字符）。",
            )
        return op_id

    @app.errorhandler(ValidationError)
    def handle_validation(exc: ValidationError):
        payload = {"ok": False, "error": exc.error, "message": exc.message}
        payload.update(exc.extra)
        return jsonify(payload), getattr(exc, "status_code", 400)

    @app.errorhandler(404)
    def handle_404(_exc):
        if request.path.startswith("/api/"):
            return jsonify({"ok": False, "error": "not_found", "message": "接口不存在。"}), 404
        return render_template("404.html"), 404

    @app.errorhandler(413)
    def handle_413(_exc):
        return (
            jsonify(
                {
                    "ok": False,
                    "error": "payload_too_large",
                    "message": "请求体超过 8MB，请减少稿件长度。",
                }
            ),
            413,
        )

    @app.post("/api/script")
    def replace_script():
        data = json_body()
        request_id = data.get("request_id")
        if request_id is not None and not isinstance(request_id, str):
            raise ValidationError("invalid_request_id", "request_id 必须是字符串。")
        if isinstance(request_id, str):
            request_id = request_id.strip() or None
        # submit_seq 是导播侧的提交单调序号；兼容几个常见别名。
        submit_seq = data.get("submit_seq")
        if submit_seq is None:
            submit_seq = data.get("client_seq", data.get("order_seq"))
        client_id = data.get("client_id")
        if client_id is None:
            client_id = data.get("director_client_id")
        return jsonify(
            store().replace_script(
                data.get("segments"),
                request_id,
                submit_seq=submit_seq,
                client_id=client_id,
            )
        )

    @app.post("/api/host/advance")
    def host_advance():
        return jsonify(store().advance_host(require_op_id(json_body())))

    @app.post("/api/interpreter/advance")
    def interpreter_advance():
        return jsonify(store().advance_interpreter(require_op_id(json_body())))

    @app.get("/api/state/director")
    def director_state():
        return jsonify(store().director_state())

    @app.get("/api/state/host")
    def host_state():
        return jsonify(store().host_view())

    @app.get("/api/state/interpreter")
    def interpreter_state():
        return jsonify(store().interpreter_view())

    @app.get("/api/health")
    def health():
        return jsonify(store().health())

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.get("/director")
    def director():
        return render_template("director.html")

    @app.get("/host")
    def host():
        return render_template("host.html", role="host")

    @app.get("/interpreter")
    def interpreter():
        return render_template("interpreter.html", role="interpreter")

    return app


app = create_app()

if __name__ == "__main__":
    app.run(
        host=os.environ.get("PROMPTER_HOST", "0.0.0.0"),
        port=int(os.environ.get("PROMPTER_PORT", "8000")),
        debug=False,
    )
