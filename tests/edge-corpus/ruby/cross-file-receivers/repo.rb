module App
  class Repo
    attr_reader :count
    def save(x); x; end # @def owner_save=save
    def self.make; 1; end # @def owner_make=make
  end
end
