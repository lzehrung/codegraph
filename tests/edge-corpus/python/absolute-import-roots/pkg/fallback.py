try:
    from .palettes import paint
except ImportError:
    from palettes import paint
    paint()  # @goto not_found=paint @not-ref relativePaint
