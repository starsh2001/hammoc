#!/usr/bin/env python3
# WeaveDoc's bundled embedding program for the optional semantic search lane: multilingual-e5-small
# (ONNX, CPU). It speaks the runtime's embedding contract (FORMATS "Retrieval"), three ways:
#
#   e5.py                      one-shot: stdin one JSON line per input {"id","text"} (prefix already
#                              applied by the runtime), stdout one line per input, IN ORDER,
#                              {"id","model","revision","dim","vector"}. Exit non-zero on any failure.
#   e5.py --serve --descriptor <file> [--idle <minutes>]
#                              resident helper: load the model once, listen on 127.0.0.1 only, write
#                              <file> {"protocol":1,"pid","port","token","model","revision","dim",
#                              "started","idle_minutes","model_mb"} when ready, answer requests, and
#                              exit by itself after <minutes> without one (default 15), removing <file>.
#                              Request: one JSON line {"token", "op": "embed", "items": [...]} → one
#                              line per item as above; {"token","op":"ping"} → {"ok":true,...};
#                              {"token","op":"stop"} → exit. A wrong token is refused.
#   e5.py --setup [--dir <d>]  download the model (huggingface_hub) and print the
#                              .weavedoc-retrieval.json this program needs.
#
# Requires: python 3.9+, numpy, onnxruntime, tokenizers (and huggingface_hub for --setup).
# The model directory is WEAVEDOC_E5_DIR, else ~/.cache/weavedoc/multilingual-e5-small/<revision>.
import json, os, sys, time, secrets, threading, socketserver

MODEL = 'intfloat/multilingual-e5-small'
REV = '614241f622f53c4eeff9890bdc4f31cfecc418b3'
DIM = 384
MAXLEN = 512
BATCH = 16


def model_dir():
    d = os.environ.get('WEAVEDOC_E5_DIR')
    return d if d else os.path.join(os.path.expanduser('~'), '.cache', 'weavedoc', 'multilingual-e5-small', REV)


def onnx_dir(base):
    # a snapshot_download folder holds onnx/ beside the tokenizer; a flat folder holds both
    for d in (os.path.join(base, 'onnx'), base):
        if os.path.exists(os.path.join(d, 'model.onnx')) and os.path.exists(os.path.join(d, 'tokenizer.json')):
            return d
    for d in (os.path.join(base, 'onnx'), base):
        if os.path.exists(os.path.join(d, 'model.onnx')) and os.path.exists(os.path.join(base, 'tokenizer.json')):
            return d
    return None


def load():
    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer
    base = model_dir()
    d = onnx_dir(base)
    if d is None:
        sys.stderr.write(f'e5.py: no model at {base} — run "python e5.py --setup" (or set WEAVEDOC_E5_DIR)\n')
        sys.exit(2)
    tokp = os.path.join(d, 'tokenizer.json')
    if not os.path.exists(tokp):
        tokp = os.path.join(base, 'tokenizer.json')
    tok = Tokenizer.from_file(tokp)
    tok.enable_truncation(MAXLEN)
    tok.enable_padding(pad_id=1, pad_token='<pad>')
    so = ort.SessionOptions()
    so.intra_op_num_threads = os.cpu_count() or 4
    sess = ort.InferenceSession(os.path.join(d, 'model.onnx'), so, providers=['CPUExecutionProvider'])
    names = [i.name for i in sess.get_inputs()]
    mb = round(os.path.getsize(os.path.join(d, 'model.onnx')) / 1048576)

    def embed(items):
        out = {}
        order = sorted(range(len(items)), key=lambda i: len(items[i]['text']))
        for s in range(0, len(order), BATCH):
            chunk = [items[i] for i in order[s:s + BATCH]]
            enc = tok.encode_batch([it['text'] for it in chunk])
            ids = np.array([e.ids for e in enc], dtype=np.int64)
            mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
            feed = {'input_ids': ids, 'attention_mask': mask}
            if 'token_type_ids' in names:
                feed['token_type_ids'] = np.zeros_like(ids)
            h = sess.run(None, feed)[0]
            m = mask[..., None].astype(np.float32)
            v = (h * m).sum(1) / np.clip(m.sum(1), 1e-9, None)
            v = v / np.linalg.norm(v, axis=1, keepdims=True)
            for it, vec in zip(chunk, v):
                out[it['id']] = {'id': it['id'], 'model': MODEL, 'revision': REV, 'dim': int(vec.shape[0]), 'vector': [float(x) for x in vec]}
        return [json.dumps(out[it['id']]) for it in items]
    return embed, mb


def one_shot():
    items = [json.loads(l) for l in sys.stdin.buffer.read().decode('utf-8').splitlines() if l.strip()]
    embed, _ = load()
    sys.stdout.write('\n'.join(embed(items)) + ('\n' if items else ''))


def serve(desc, idle_min):
    embed, mb = load()
    token = secrets.token_hex(16)
    lock = threading.Lock()
    state = {'last': time.time()}

    class H(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                req = json.loads(self.rfile.readline().decode('utf-8'))
            except Exception:
                return
            if req.get('token') != token:
                self.wfile.write(b'{"ok":false,"error":"token"}\n')
                return
            state['last'] = time.time()
            op = req.get('op')
            if op == 'ping':
                self.wfile.write((json.dumps({'ok': True, 'pid': os.getpid(), 'model': MODEL, 'revision': REV, 'idle_left_s': max(0, int(idle_min * 60 - (time.time() - state['last'])))}) + '\n').encode())
            elif op == 'stop':
                self.wfile.write(b'{"ok":true}\n')
                threading.Thread(target=quit_now, daemon=True).start()
            elif op == 'embed':
                with lock:
                    lines = embed(req.get('items') or [])
                self.wfile.write(('\n'.join(lines) + '\n').encode())
                state['last'] = time.time()

    class S(socketserver.ThreadingTCPServer):
        daemon_threads = True
        allow_reuse_address = False

    srv = S(('127.0.0.1', 0), H)

    def remove_desc():
        # read, close, THEN remove: Windows refuses to delete a file that is still open
        try:
            with open(desc, encoding='utf-8') as f:
                ours = json.load(f).get('pid') == os.getpid()
            if ours:
                os.remove(desc)
        except Exception:
            pass

    def quit_now():
        remove_desc()
        srv.shutdown()

    def watchdog():
        while True:
            time.sleep(min(5, max(0.5, idle_min * 60 / 10)))
            if time.time() - state['last'] > idle_min * 60:
                quit_now()
                return

    info = {'protocol': 1, 'pid': os.getpid(), 'port': srv.server_address[1], 'token': token, 'model': MODEL, 'revision': REV,
            'dim': DIM, 'started': time.strftime('%Y-%m-%dT%H:%M:%S'), 'idle_minutes': idle_min, 'model_mb': mb}
    tmp = f'{desc}.{os.getpid()}.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(info, f)
    os.replace(tmp, desc)
    threading.Thread(target=watchdog, daemon=True).start()
    srv.serve_forever()
    remove_desc()


def setup(target):
    from huggingface_hub import snapshot_download
    os.makedirs(target, exist_ok=True)
    snapshot_download(MODEL, revision=REV, local_dir=target, allow_patterns=['onnx/model.onnx', 'onnx/tokenizer.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json', 'sentencepiece.bpe.model'])
    if onnx_dir(target) is None:
        sys.stderr.write(f'e5.py --setup: the download at {target} holds no model.onnx with a tokenizer\n')
        sys.exit(1)
    me = os.path.abspath(__file__).replace('\\', '/')
    cmd = [sys.executable.replace('\\', '/'), '-I', me]
    if os.environ.get('WEAVEDOC_E5_DIR') is None and target != model_dir():
        sys.stderr.write(f'note: the model is at {target}; set WEAVEDOC_E5_DIR={target} for the runtime, or use the default folder\n')
    print(json.dumps({'embed': {'command': cmd, 'model': MODEL, 'revision': REV, 'dim': DIM, 'normalized': True,
                                'query_prefix': 'query: ', 'passage_prefix': 'passage: ', 'timeout_ms': 1800000}}, ensure_ascii=False))


if __name__ == '__main__':
    a = sys.argv[1:]
    if '--setup' in a:
        i = a.index('--dir') if '--dir' in a else -1
        setup(a[i + 1] if i >= 0 else model_dir())
    elif '--serve' in a:
        desc = a[a.index('--descriptor') + 1]
        idle = float(a[a.index('--idle') + 1]) if '--idle' in a else 15.0
        serve(desc, idle)
    else:
        one_shot()
