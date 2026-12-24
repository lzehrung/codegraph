require_relative "other"
require_relative 'repo'
module App
  class Main
    def e; l = Repo.new; l.save(1); end # @goto owner_save
    def f; Repo.make; end # @goto owner_make
    def g; App::Repo.make; end # @goto owner_make
    def h; Repo.new.save(1); end # @goto owner_save
  end
end
