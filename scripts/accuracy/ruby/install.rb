# frozen_string_literal: true

# Unpacks each library. Nothing of a library runs here: those with a build script are refused.
require "rubygems/package"
require "rubygems/installer"

Dir["/tmp/gems/*.gem"].sort.each do |file|
  package = Gem::Package.new(file)
  raise "#{file} needs a build script" unless package.spec.extensions.empty?

  Gem::Installer.new(package, ignore_dependencies: true, force: true, document: [], wrappers: true).install
end
