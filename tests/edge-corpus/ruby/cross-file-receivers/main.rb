require_relative "other"
require_relative 'repo'
module App
  class Main
    def e; l = Repo.new; l.save(1); end # @goto owner_save @known-gap missing_cross_ctor_local observed=not_found
    def f; Repo.make; end # @goto owner_make @known-gap missing_cross_static observed=not_found
    def g; App::Repo.make; end # @goto owner_make @known-gap missing_cross_qualified_static observed=not_found
    def h; Repo.new.save(1); end # @goto owner_save @known-gap missing_cross_chained_ctor observed=not_found
  end
end
