class Command < Thor
  def invoke_command(command, *args) # @def external_thor_command=invoke_command @rename external_thor_command unsafe
    super
  end
end
