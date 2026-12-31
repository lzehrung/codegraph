class Cat
  def call_out = "meow" # @def cat_call=call_out
end

class Cow
  def call_out = "moo" # @def cow_call=call_out
end

def ask(animal) = animal.call_out # @goto cat_call=call_out
def never_asked(animal) = animal.call_out
def upper(text) = text.upcase # @goto not_found=upcase

ask(Cat.new)
known = Cow.new
known.call_out # @goto cow_call=call_out
changed = Cow.new
changed = Cat.new if changed.nil?
changed.call_out # @goto cow_call=call_out
