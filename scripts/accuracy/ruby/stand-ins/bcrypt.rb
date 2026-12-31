# frozen_string_literal: true

# The real library is written in C and needs a build script. Tests only need equal answers for equal passwords.
module BCrypt
  class Engine
    MIN_COST = 4
    DEFAULT_COST = 12
    class << self
      attr_accessor :cost
    end
    self.cost = 4
  end

  class Password < String
    def self.create(secret, *, **) = new("$2a$12$#{[secret.to_s].pack("m0").ljust(53, ".")}")
    def ==(other) = super(self.class.create(other)) || super
    alias is_password? ==
    def cost = Engine::MIN_COST
    def salt = self[0, 29]
  end
end
