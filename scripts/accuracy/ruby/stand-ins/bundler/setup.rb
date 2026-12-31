# frozen_string_literal: true

# Every library is on the load path already. `Bundler.require` loads those that the project's Gemfile names.
module Bundler
  class Gemfile
    def initialize = @names = []
    attr_reader :names

    def gem(name, *, require: name, **) = names.concat(Array(require || []))
    def group(*, **) = yield
    alias platforms group
    def method_missing(*, **) = nil
    def respond_to_missing?(*) = true
  end

  def self.require(*)
    gemfile = Gemfile.new
    gemfile.instance_eval(File.read("Gemfile"), "Gemfile")
    gemfile.names.each do |name|
      name == true ? next : Kernel.require(name)
    rescue LoadError
      begin
        Kernel.require(name.tr("-", "/"))
      rescue LoadError
        nil # Needs a build script, or is a tool that the project does not call.
      end
    end
  end
end
