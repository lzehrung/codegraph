LIMIT = 1 # @def top_limit=LIMIT

module Store # @def store=Store
  LIMIT = 2 # @def store_limit=LIMIT

  class Shelf # @def shelf=Shelf
    def capacity
      LIMIT # @goto store_limit=LIMIT
    end

    class Label # @def label=Label
      TEXT = "shelf" # @def label_text=TEXT
    end
  end
end

class Store::Counter # @goto store=Store @def counter=Counter
  def capacity
    LIMIT # @goto top_limit=LIMIT @not-ref store_limit
  end

  def shelf
    Store::Shelf::Label::TEXT # @goto store=Store @goto shelf=Shelf @goto label=Label @goto label_text=TEXT
  end
end

::LIMIT # @goto top_limit=LIMIT
String # @goto not_found=String

class Safe
  CODE = 1 # @def code=CODE
  private_constant :CODE # @goto code=CODE
end
