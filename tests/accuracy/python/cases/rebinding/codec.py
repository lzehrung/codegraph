try:
    import json as engine  # @def json-engine=engine
except ImportError:
    engine = None  # @def no-engine=engine

if engine:  # @goto no-engine=engine @ref json-engine

    def encode(value):  # @def fast-encode=encode
        return engine.dumps(value)

else:

    def encode(value):  # @def slow-encode=encode
        return repr(value)


def decode(text):  # @def old-decode=decode
    return text


def decode_all(texts):
    return [decode(text) for text in texts]  # @goto decode @ref old-decode


def decode(text):  # @def decode
    return engine.loads(text)


def round_trip(value):
    return decode(encode(value))  # @goto decode=decode @goto fast-encode=encode @goto slow-encode=encode
